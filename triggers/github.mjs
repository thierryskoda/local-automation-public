import { execFile } from 'node:child_process';

import { AutomationError } from '../core/errors.mjs';

// A paged GraphQL search per organization finds the open pull requests waiting on the
// signed-in account, who is still requested on each, and when each request was made.
// No model is involved.
const REVIEWER = `requestedReviewer {
  __typename
  ... on User { login }
  ... on Team { slug organization { login } }
}`;
const QUERY = `query($q: String!, $after: String) {
  viewer { login }
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        id number url isDraft
        repository { nameWithOwner }
        author { login }
        reviewRequests(first: 100) { pageInfo { hasNextPage } nodes { ${REVIEWER} } }
        timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 30) {
          pageInfo { hasPreviousPage }
          nodes { ... on ReviewRequestedEvent { id createdAt ${REVIEWER} } }
        }
      }
    }
  }
}`;
const GH_TIMEOUT_MS = 60_000;
// GitHub search returns at most 1,000 results; past that, fail rather than miss requests.
const MAX_SEARCH_PAGES = 20;
const GH_MAX_BUFFER = 16 * 1024 * 1024;

export function searchQuery(match, org) {
  // `review-requested` includes requests to my teams; `user-review-requested` is by name only.
  const who = match.teams?.length ? 'review-requested:@me' : 'user-review-requested:@me';
  return `is:open is:pr archived:false ${who} org:${org} sort:updated-desc`;
}

function runGh(args, execFileImpl) {
  return new Promise((resolve, reject) => {
    execFileImpl('gh', args, { timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER }, (error, stdout) => {
      if (error) {
        reject(new AutomationError('GITHUB_SEARCH_FAILED', 'The GitHub search failed.'));
        return;
      }
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new AutomationError('GITHUB_SEARCH_INVALID', 'GitHub returned invalid JSON.')); }
    });
  });
}

export async function fetchReviewRequests(match, { execFileImpl = execFile } = {}) {
  const pages = [];
  for (const org of match.orgs) {
    let after = null;
    for (let page = 0; ; page += 1) {
      if (page === MAX_SEARCH_PAGES) {
        throw new AutomationError('GITHUB_SEARCH_TRUNCATED', 'More pull requests match than GitHub search can return.');
      }
      const args = ['api', 'graphql', '-f', `q=${searchQuery(match, org)}`, '-f', `query=${QUERY}`,
        ...(after ? ['-f', `after=${after}`] : [])];
      const response = await runGh(args, execFileImpl);
      const search = response?.data?.search;
      if (response?.errors?.length || !response?.data?.viewer?.login || !Array.isArray(search?.nodes)
          || typeof search.pageInfo?.hasNextPage !== 'boolean'
          || (search.pageInfo.hasNextPage && typeof search.pageInfo.endCursor !== 'string')) {
        throw new AutomationError('GITHUB_SEARCH_INVALID', 'GitHub returned an incomplete search.');
      }
      if (search.issueCount > 1000) throw new AutomationError('GITHUB_SEARCH_TRUNCATED', 'GitHub search exceeded its result limit.');
      if (pages.length && pages[0].viewer.login.toLowerCase() !== response.data.viewer.login.toLowerCase()) {
        throw new AutomationError('GITHUB_SEARCH_INVALID', 'GitHub account changed during the search.');
      }
      pages.push(response.data);
      if (!search.pageInfo.hasNextPage) break;
      after = search.pageInfo.endCursor;
    }
  }
  return pages;
}

function requestedLabel(reviewer, viewer, teams) {
  if (reviewer?.__typename === 'User') {
    return reviewer.login?.toLowerCase() === viewer ? 'me by name' : null;
  }
  if (reviewer?.__typename === 'Team' && reviewer.slug && reviewer.organization?.login) {
    const team = `${reviewer.organization.login}/${reviewer.slug}`;
    return teams.has(team.toLowerCase()) ? team : null;
  }
  return null;
}

// GraphQL names a bot `dependabot` where the website shows `dependabot[bot]`.
function authorKey(login) {
  return login.toLowerCase().replace(/\[bot\]$/, '');
}

// Turns search pages into events. The event ID names the exact review request, so a
// pull request that reappears in search is the same event, and a fresh request after
// a review is a new one. Only a reviewer still requested counts: an old request that
// was already reviewed never resurfaces because another of my teams was asked.
export function reviewRequestEvents(pages, match) {
  const teams = new Set((match.teams ?? []).map((team) => team.toLowerCase()));
  const excluded = new Set((match.exclude_authors ?? []).map(authorKey));
  const events = new Map();
  for (const page of pages) {
    const viewer = page.viewer.login.toLowerCase();
    for (const pr of page.search.nodes) {
      if (!pr?.id || !Number.isSafeInteger(pr.number) || typeof pr.url !== 'string'
          || !/^https:\/\/github\.com\/[^\s]+\/pull\/[0-9]+$/.test(pr.url)
          || typeof pr.repository?.nameWithOwner !== 'string') continue;
      if (pr.isDraft && match.include_drafts !== true) continue;
      if (pr.author?.login && excluded.has(authorKey(pr.author.login))) continue;
      if (pr.reviewRequests?.pageInfo?.hasNextPage) {
        throw new AutomationError('GITHUB_SEARCH_TRUNCATED', 'GitHub returned a partial reviewer list.');
      }
      const pending = new Set((pr.reviewRequests?.nodes ?? [])
        .map((node) => requestedLabel(node?.requestedReviewer, viewer, teams)).filter(Boolean));
      let latest = null;
      for (const item of pr.timelineItems?.nodes ?? []) {
        const label = requestedLabel(item?.requestedReviewer, viewer, teams);
        if (label && pending.has(label) && typeof item.id === 'string' && typeof item.createdAt === 'string'
            && (!latest || item.createdAt >= latest.createdAt)) latest = { ...item, label };
      }
      if (!latest && pending.size && pr.timelineItems?.pageInfo?.hasPreviousPage) {
        throw new AutomationError('GITHUB_SEARCH_TRUNCATED', 'A pending review request is outside the returned history.');
      }
      if (!latest) continue;
      const repo = pr.repository.nameWithOwner;
      const eventId = `github-review:${repo}#${pr.number}:${latest.id}`;
      events.set(eventId, {
        eventId, repo, number: pr.number, url: pr.url,
        requestedAt: latest.createdAt, requested: latest.label,
      });
    }
  }
  return [...events.values()];
}
