import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { writePrivateJson } from '../core/private-state.mjs';
import { createDeckServer, allowedHost } from '../deck/server.mjs';
import { ABOUT, collectSnapshot, describeHandler, decisionUrl, recentActivity } from '../deck/snapshot.mjs';

const SECRET = 'SECRET-BODY-TEXT';
const NOW = Date.parse('2026-10-06T21:00:00Z');

function fakeHome() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'deck-'));
  const base = path.join(home, 'Library', 'Application Support', 'Local Automation');
  writePrivateJson(path.join(base, 'github', 'config.json'), {
    rules: [
      { name: 'review', event: 'pull_request_changed', repository: 'Team/widgets', command: ['env', 'X=1', '/bin/review-pr', '{pr_number}'], working_directory: `${home}/lp`, coalesce_group: 'pr', pull_request_authors: ['alice', 'bob'] },
      { name: 'project-job', event: 'issue_comment', repository: 'me/local-automation', command: ['python3', '/repo/scripts/agent-jobs/comment_job.py'], working_directory: '/repo' },
    ],
  });
  writePrivateJson(path.join(base, 'github', 'state.json'), {
    last_successful_poll_at: '2026-10-06T20:59:30Z',
    jobs: {
      a: { rule: 'review', status: 'running', started_at: '2026-10-06T20:55:00Z', stdout: SECRET, stderr: SECRET, event: { pull_request: { number: 7, url: 'https://github.com/Team/widgets/pull/7' }, raw: { title: SECRET, body: SECRET } } },
      b: { rule: 'review', status: 'pending', event: { pull_request: { number: 8, url: 'https://github.com/Team/widgets/pull/8' } } },
      c: { rule: 'review', status: 'complete', outcome_status: 'blocked', started_at: '2026-10-06T20:00:00Z', finished_at: '2026-10-06T20:10:00Z', stdout: SECRET, event: { pull_request: { number: 6, url: 'javascript:alert(1)' } } },
    },
  });
  return home;
}

function snapshot(home, nowMs = NOW) {
  return collectSnapshot({
    home,
    nowMs,
    launchctl: () => new Map([['org.localautomation.github-local-runner', { pid: null }], ['org.localautomation.github-local-runner-watchdog', { pid: null }], ['org.localautomation.local-automation.whatsapp', { pid: 1 }], ['org.localautomation.local-automation.whatsapp-capture', { pid: 2 }]]),
    whatsappStatus: () => ({ healthy: true, heartbeatAgeSeconds: 4, failedEventCount: 0, subscriptions: [{ subscriptionId: 'widgets/group', displayName: 'Team chat' }] }),
    captureStatus: () => ({ healthy: true, subscriptions: ['widgets/group'] }),
    slackStatus: () => null,
  });
}

test('decision references match the runner validation contract', () => {
  const cases = JSON.parse(readFileSync(new URL('./fixtures/decision-links.json', import.meta.url)));
  for (const item of cases) {
    const job = { outcome_status: item.output.status, decision_url: item.output.decision_url, event: item.event };
    assert.equal(decisionUrl(job), item.expected, item.name);
  }
});

test('deck links a current question and retires it only for its owning run or a newer head', () => {
  const home = fakeHome();
  const statePath = path.join(home, 'Library', 'Application Support', 'Local Automation', 'github', 'state.json');
  const event = { repository: 'Team/widgets', pull_request: { number: 7, head_sha: 'a'.repeat(40), url: 'https://github.com/Team/widgets/pull/7' } };
  const questionUrl = `${event.pull_request.url}#issuecomment-123`;
  const question = { rule: 'review', status: 'complete', outcome_status: 'needs_decision', decision_url: questionUrl, queued_at: '2026-10-06T20:00:00Z', finished_at: '2026-10-06T20:10:00Z', event, stdout: SECRET };
  const later = { ...question, outcome_status: 'done', decision_url: null, queued_at: '2026-10-06T20:30:00Z', finished_at: '2026-10-06T20:40:00Z' };
  const check = (jobs) => {
    writePrivateJson(statePath, { jobs });
    const result = snapshot(home);
    assert.equal(JSON.stringify(result).includes(SECRET), false);
    return result.activity.find((item) => item.at === new Date(question.finished_at).toISOString());
  };
  assert.equal(check({ question }).url, questionUrl);
  assert.equal(check({ question, later }).url, event.pull_request.url);
  assert.equal(check({ question, later }).outcome, 'earlier decision request');
  assert.equal(check({ question, later: { ...later, rule: 'other' } }).url, questionUrl);
  assert.equal(check({ question, later: { ...later, event: { ...event, repository: 'other/widgets' } } }).url, questionUrl);
  assert.equal(check({ question, later: { ...later, status: 'failed_terminal' } }).url, questionUrl);
  assert.equal(check({ question, later: { ...later, status: 'pending', event: { ...event, pull_request: { ...event.pull_request, head_sha: 'b'.repeat(40) } } } }).url, event.pull_request.url);
  assert.equal(check({ question: { ...question, attention_retired: true } }).url, event.pull_request.url);
  const overtook = { ...later, queued_at: '2026-10-06T20:01:00Z', finished_at: '2026-10-06T20:02:00Z' };
  assert.equal(check({ question, overtook }).url, questionUrl);
  const oldHeadRetry = { ...later, queued_at: '2026-10-06T19:59:00Z', event: { ...event, pull_request: { ...event.pull_request, head_sha: 'b'.repeat(40) } } };
  assert.equal(check({ question, oldHeadRetry }).url, questionUrl);
});

test('deck snapshot maps listeners to handlers without leaking output, titles, or bodies', () => {
  const result = snapshot(fakeHome());
  const text = JSON.stringify(result);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes('javascript:'), false);

  const widgets = result.projects.find((project) => project.id === 'widgets');
  const local = result.projects.find((project) => project.id === 'local-automation');
  assert.deepEqual(result.projects.map((project) => project.id), ['local-automation', 'widgets']);
  const review = widgets.handlers.find((handler) => handler.kind === 'review');
  assert.equal(review.label, 'AI pull request review');
  assert.equal(review.about, ABOUT.review);
  assert.ok(widgets.handlers.every((handler) => typeof handler.about === 'string' && handler.about.length > 20));
  assert.equal(review.waiting, 1);
  assert.deepEqual(review.running.map(({ ref, url }) => [ref, url]), [['PR #7', 'https://github.com/Team/widgets/pull/7']]);
  assert.equal(widgets.inputs.find((input) => input.source === 'github').detail, 'on PRs by alice or bob');
  assert.deepEqual(widgets.inputs.find((input) => input.source === 'whatsapp').handlers, ['widgets:notify', 'widgets:capture']);
  assert.equal(widgets.handlers.find((handler) => handler.kind === 'capture').attention, null);

  const codex = local.handlers.find((handler) => handler.kind === 'chat');
  assert.equal(codex.about, ABOUT.chat);
  assert.equal(codex.running.length, 0);

  assert.equal(result.running, 1);
  assert.deepEqual(widgets.problems, []);
  assert.deepEqual(local.problems, []);
  assert.equal(result.activity.find((item) => item.ref === 'PR #6').url, null);
});

test('deck lists wildcard rules and static handler wiring without command arguments', () => {
  const home = fakeHome();
  const configPath = path.join(home, 'Library', 'Application Support', 'Local Automation', 'github', 'config.json');
  writePrivateJson(configPath, { rules: [{
    name: 'conflict', event: 'pull_request_conflicted', repository: 'ExampleOrg/*',
    command: ['python3', '/repo/scripts/agent-jobs/comment_job.py', SECRET],
    working_directory: home, actors: ['alice'],
  }] });
  const result = snapshot(home);
  const project = result.projects.find((item) => item.name === 'ExampleOrg');
  assert.ok(project);
  assert.equal(project.rules[0].name, 'conflict');
  assert.equal(project.rules[0].handlerPath, '/repo/scripts/agent-jobs/comment_job.py');
  assert.equal(project.rules[0].workingDirectory, home);
  assert.equal(project.rules[0].filters, 'actors: alice · drafts excluded');
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test('deck project alias groups WhatsApp subscriptions with their project GitHub rules', () => {
  const home = fakeHome();
  mkdirSync(path.join(home, 'lp'));
  writePrivateJson(path.join(home, 'Library', 'Application Support', 'Local Automation', 'deck', 'config.json'), {
    projectAliases: { widgets: 'lp' },
  });
  const result = snapshot(home);
  assert.deepEqual(result.projects.map((project) => project.id), ['local-automation', 'lp']);
  const lp = result.projects.find((project) => project.id === 'lp');
  assert.deepEqual(new Set(lp.inputs.map((input) => input.source)), new Set(['github', 'whatsapp']));
  assert.deepEqual(new Set(lp.handlers.map((handler) => handler.kind)), new Set(['review', 'notify', 'capture']));
  assert.equal(lp.inputs.find((input) => input.source === 'whatsapp').id, 'lp:whatsapp:widgets/group');
});

test('deck shows a source problem once, on the projects that source feeds', () => {
  const home = fakeHome();
  const result = collectSnapshot({
    home,
    nowMs: NOW,
    launchctl: () => new Map([['org.localautomation.local-automation.whatsapp', { pid: 1 }]]),
    whatsappStatus: () => ({ healthy: false, heartbeatAgeSeconds: 3 * 86400, failedEventCount: 2, subscriptions: [{ subscriptionId: 'widgets/group', displayName: 'Team chat' }] }),
    captureStatus: () => ({ healthy: true, subscriptions: [] }),
    slackStatus: () => null,
  });
  const widgets = result.projects.find((project) => project.id === 'widgets');
  const local = result.projects.find((project) => project.id === 'local-automation');
  assert.deepEqual(widgets.problems, ['GitHub runner: not loaded in launchd', 'WhatsApp: checked 3 days ago, 2 alerts failed']);
  assert.deepEqual(local.problems, ['GitHub runner: not loaded in launchd']);
});

test('deck reports WhatsApp partial coverage with independent freshness and full-check times', () => {
  const home = fakeHome();
  const subscriptions = [
    { subscriptionId: 'widgets/group', displayName: 'Team chat' },
    { subscriptionId: 'widgets-extra/chat', displayName: 'Other chat' },
    { subscriptionId: 'notify-only/chat', displayName: 'Notification only' },
  ];
  const partialStatus = {
    status: 'PARTIAL', healthy: false, heartbeatAgeSeconds: 3 * 86400,
    unavailableSubscriptionIds: [SECRET],
  };
  const show = (nowMs, status = 'PARTIAL') => {
    const result = collectSnapshot({
      home, nowMs,
      launchctl: () => new Map([['org.localautomation.local-automation.whatsapp', { pid: 1 }], ['org.localautomation.local-automation.whatsapp-capture', { pid: 2 }]]),
      whatsappStatus: () => ({
        ...partialStatus, status, subscriptions, intervalSeconds: 5, failedEventCount: 2,
        lastPartialPollAt: new Date(NOW - 5000).toISOString(),
      }),
      captureStatus: () => ({
        ...partialStatus, status, subscriptions: ['widgets/group', 'widgets-extra/chat'], intervalSeconds: 15,
        lastPartialCaptureAt: new Date(NOW - 15_000).toISOString(),
      }),
      slackStatus: () => null,
    });
    const widgets = result.projects.find(({ id }) => id === 'widgets');
    assert.equal(JSON.stringify(result).includes(SECRET), false);
    assert.equal(result.projects.find(({ id }) => id === 'notify-only').handlers.some(({ kind }) => kind === 'capture'), false);
    return {
      notify: widgets.problems.find((problem) => problem.startsWith('WhatsApp: ')),
      capture: widgets.handlers.find(({ kind }) => kind === 'capture').attention,
    };
  };

  assert.deepEqual(show(NOW), {
    notify: 'WhatsApp: partial coverage, checked 5s ago, last full check 3 days ago, 2 alerts failed',
    capture: 'partial coverage, checked 15s ago, last full check 3 days ago',
  });
  assert.deepEqual(show(NOW + 11_000), {
    notify: 'WhatsApp: partial coverage stale, last partial check 16s ago, last full check 3 days ago, 2 alerts failed',
    capture: 'partial coverage, checked 26s ago, last full check 3 days ago',
  });
  assert.equal(show(NOW + 31_000).capture, 'partial coverage stale, last partial check 46s ago, last full check 3 days ago');
  assert.deepEqual(show(NOW, 'BLOCKED'), {
    notify: 'WhatsApp: blocked, last full check 3 days ago, 2 alerts failed',
    capture: 'blocked, last full check 3 days ago',
  });
});

test('deck reports unreadable capture status once without inventing capture bindings', () => {
  const result = collectSnapshot({
    home: fakeHome(), nowMs: NOW,
    launchctl: () => new Map([['org.localautomation.local-automation.whatsapp', { pid: 1 }], ['org.localautomation.local-automation.whatsapp-capture', { pid: 2 }]]),
    whatsappStatus: () => ({ healthy: true, heartbeatAgeSeconds: 5, subscriptions: [
      { subscriptionId: 'widgets/group', displayName: 'Team chat' },
      { subscriptionId: 'notify-only/chat', displayName: 'Notification only' },
    ] }),
    captureStatus: () => { throw new Error(SECRET); },
    slackStatus: () => null,
  });
  const whatsappInputs = result.projects.flatMap(({ inputs }) => inputs.filter(({ source }) => source === 'whatsapp'));
  assert.deepEqual(whatsappInputs.map(({ handlers }) => handlers), [['notify-only:notify'], ['widgets:notify']]);
  assert.equal(result.projects.some(({ handlers }) => handlers.some(({ kind }) => kind === 'capture')), false);
  assert.deepEqual(result.sourceProblems, ['WhatsApp capture: status unavailable']);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test('deck preserves independent partial capture status when monitor bindings are unreadable', () => {
  const result = collectSnapshot({
    home: fakeHome(), nowMs: NOW,
    launchctl: () => new Map([['org.localautomation.local-automation.whatsapp', { pid: 1 }], ['org.localautomation.local-automation.whatsapp-capture', { pid: 2 }]]),
    whatsappStatus: () => { throw new Error(SECRET); },
    captureStatus: () => ({
      status: 'PARTIAL', healthy: false, subscriptions: ['widgets/group', 'capture-only/chat'],
      unavailableSubscriptionIds: [SECRET], heartbeatAgeSeconds: 120, intervalSeconds: 15,
      lastPartialCaptureAt: new Date(NOW - 5000).toISOString(),
    }),
    slackStatus: () => null,
  });
  assert.deepEqual(result.sourceProblems, [
    'WhatsApp notifications: status unavailable',
    'WhatsApp capture: partial coverage, checked 5s ago, last full check 2 min ago',
  ]);
  const text = JSON.stringify(result);
  assert.equal(text.includes(SECRET) || text.includes('capture-only'), false);
  assert.equal(result.projects.some(({ inputs }) => inputs.some(({ source }) => source === 'whatsapp')), false);
});

test('deck shows every Slack subscription as a notification input without exposing selectors or messages', () => {
  const subscriptions = ['#co-general', '#dept-marketing', '#dept-commercial', '#support-product', '#mixpanel-alerts']
    .map((displayName, index) => ({ subscriptionId: `slack/channel-${index}`, displayName }));
  const result = collectSnapshot({
    home: fakeHome(), nowMs: NOW,
    launchctl: () => new Map([['org.localautomation.local-automation.slack', { pid: 1 }]]),
    whatsappStatus: () => null, captureStatus: () => null,
    slackStatus: () => ({ healthy: true, heartbeatAgeSeconds: 14, failedEventCount: 0, subscriptions,
      selector: SECRET, recentDeliveries: [
        { subscriptionId: 'slack/channel-0', deliveredAt: '2026-10-06T20:00:00Z', body: SECRET },
        { subscriptionId: 'slack/channel-2', deliveredAt: '2026-10-06T20:30:00Z' },
      ] }),
  });
  const slack = result.projects.find((project) => project.name === 'Slack');
  assert.ok(slack);
  assert.deepEqual(slack.inputs.map((input) => input.label), subscriptions.map((subscription) => subscription.displayName));
  assert.ok(slack.inputs.every((input) => input.source === 'slack' && input.handlers.length === 1));
  assert.equal(slack.handlers.length, 1);
  assert.equal(slack.handlers[0].label, 'Mac notification');
  assert.deepEqual(slack.handlers[0].last, { at: '2026-10-06T20:30:00.000Z', outcome: 'notified', tone: 'ok' });
  assert.deepEqual(slack.problems, []);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
  assert.equal(result.activity.filter((item) => item.project === 'Slack').length, 0);
});

test('deck flags a stopped or unhealthy Slack listener on its project card', () => {
  const base = { home: fakeHome(), nowMs: NOW, whatsappStatus: () => null, captureStatus: () => null,
    slackStatus: () => ({ healthy: false, heartbeatAgeSeconds: 120, failedEventCount: 2,
      subscriptions: [{ subscriptionId: 'slack/general', displayName: '#general' }] }) };
  const stopped = collectSnapshot({ ...base, launchctl: () => new Map() });
  assert.deepEqual(stopped.projects.find((project) => project.name === 'Slack').problems, ['Slack: not loaded in launchd']);
  const stale = collectSnapshot({ ...base, launchctl: () => new Map([['org.localautomation.local-automation.slack', { pid: 1 }]]) });
  assert.deepEqual(stale.projects.find((project) => project.name === 'Slack').problems, ['Slack: checked 2 min ago, 2 alerts failed']);
});

test('deck shows Slack project delivery as a Codex path', () => {
  const result = collectSnapshot({
    home: fakeHome(), nowMs: NOW,
    launchctl: () => new Map([['org.localautomation.local-automation.slack', { pid: 1 }]]),
    whatsappStatus: () => null, captureStatus: () => null,
    slackStatus: () => ({ healthy: true, heartbeatAgeSeconds: 10, failedEventCount: 0,
      delivery: 'handler',
      subscriptions: [{ subscriptionId: 'project/sdk-alerts', displayName: '#bot-mobile-sdk' }],
      recentDeliveries: [{ subscriptionId: 'project/sdk-alerts', deliveredAt: '2026-10-08T12:00:00Z' }] }),
  });
  const project = result.projects.find((project) => project.name === 'project');
  assert.equal(project.handlers[0].label, 'Codex project job');
  assert.equal(project.handlers[0].last.outcome, 'handed to project handler');
  assert.equal(JSON.stringify(project).includes('Mac notification'), false);
});

test('deck follows the installed GitHub runner config and legacy state path', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'deck-legacy-'));
  const projectFolder = path.join(home, 'project');
  const configPath = path.join(home, 'coding', 'github-local-runner', 'config.json');
  const statePath = path.join(home, 'Library', 'Application Support', 'GitHub Local Runner', 'state.json');
  const plistPath = path.join(home, 'Library', 'LaunchAgents', 'org.localautomation.github-local-runner.plist');
  mkdirSync(projectFolder);
  writePrivateJson(configPath, { rules: [{ name: 'comments', event: 'pull_request_comment', repository: 'Team/widgets',
    working_directory: projectFolder, command: ['python3', '/repo/scripts/agent-jobs/comment_job.py'] }] });
  chmodSync(configPath, 0o644);
  writePrivateJson(statePath, { last_successful_poll_at: '2026-10-06T20:59:30Z', jobs: {} });
  mkdirSync(path.dirname(plistPath), { recursive: true });
  writeFileSync(plistPath, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>ProgramArguments</key><array>
<string>/usr/bin/python3</string><string>/repo/connectors/github/runner.py</string>
<string>--config</string><string>${configPath}</string><string>run</string>
</array></dict></plist>`);
  const result = collectSnapshot({ home, nowMs: NOW,
    launchctl: () => new Map([['org.localautomation.github-local-runner', { pid: 1 }],
      ['org.localautomation.github-local-runner-watchdog', { pid: 2 }]]),
    whatsappStatus: () => null, captureStatus: () => null, slackStatus: () => null });
  assert.deepEqual(result.projects.map((project) => project.name), ['project']);
  assert.equal(result.projects[0].inputs[0].label, 'widgets: Pull request comments');
  assert.equal(result.activity.length, 0);
  assert.deepEqual(result.projects[0].problems, []);
  assert.deepEqual(result.runner, { slots: 1, running: 0 });
  const stale = collectSnapshot({ home, nowMs: NOW + 6 * 60_000,
    launchctl: () => new Map([['org.localautomation.github-local-runner', { pid: 1 }],
      ['org.localautomation.github-local-runner-watchdog', { pid: 2 }]]),
    whatsappStatus: () => null, captureStatus: () => null, slackStatus: () => null });
  assert.deepEqual(stale.projects[0].problems, ['GitHub runner: last successful check 7 min ago']);
});

test('job timeline puts running, then waiting, then finished jobs, keeping last week\'s problems', () => {
  const at = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
  const items = Array.from({ length: 15 }, (_, index) => ({ state: 'done', at: at(index), tone: 'ok' }));
  items.push({ state: 'done', at: at(3 * 24 * 60), tone: 'bad' }, { state: 'done', at: at(9 * 24 * 60), tone: 'bad' });
  items.push({ state: 'waiting', at: at(2), since: at(2) }, { state: 'running', at: at(1), since: at(1) });
  const recent = recentActivity(items, NOW);
  assert.equal(recent.length, 15);
  assert.deepEqual(recent.slice(0, 2).map((item) => item.state), ['running', 'waiting']);
  assert.equal(recent.at(-1).at, at(3 * 24 * 60));
});

test('deck lists every running job and says why each waiting job waits', () => {
  const home = fakeHome();
  const statePath = path.join(home, 'Library', 'Application Support', 'Local Automation', 'github', 'state.json');
  const pr = (number, extra) => ({ rule: 'review', event: { event: 'pull_request_changed', repository: 'Team/widgets', pull_request: { number, url: `https://github.com/Team/widgets/pull/${number}` } }, ...extra });
  writePrivateJson(statePath, {
    last_successful_poll_at: '2026-10-06T20:59:30Z',
    jobs: {
      r1: pr(1, { status: 'running', started_at: '2026-10-06T20:50:00Z' }),
      r2: pr(2, { status: 'running', started_at: '2026-10-06T20:55:00Z' }),
      same: pr(1, { status: 'pending', queued_at: '2026-10-06T20:51:00Z' }),
      later: pr(3, { status: 'pending', queued_at: '2026-10-06T20:52:00Z', not_before: '2026-10-06T21:04:30Z' }),
      next: pr(4, { status: 'failed_retryable', queued_at: '2026-10-06T20:53:00Z' }),
    },
  });
  const result = snapshot(home);
  const review = result.projects.find((project) => project.id === 'widgets').handlers.find((handler) => handler.kind === 'review');
  assert.equal(review.running.length, 2);
  assert.equal(review.waiting, 3);
  const jobs = result.activity.filter((item) => item.handlerId === review.id);
  assert.deepEqual(jobs.map(({ state, ref, reason }) => [state, ref, reason ?? null]), [
    ['running', 'PR #1', null],
    ['running', 'PR #2', null],
    ['waiting', 'PR #1', 'waits for the running job on PR #1'],
    ['waiting', 'PR #3', 'starts in 5 min'],
    ['waiting', 'PR #4', 'attempt 1 of 3 failed, waits for a free slot'],
  ]);
});

test('deck names the trigger and links to the exact comment, never its body', () => {
  const home = fakeHome();
  const statePath = path.join(home, 'Library', 'Application Support', 'Local Automation', 'github', 'state.json');
  const comment = (id, actor) => ({
    event: 'pull_request_comment', repository: 'Team/widgets', actor, pull_request: { number: 9, url: 'https://github.com/Team/widgets/pull/9' },
    comment: { id, kind: 'conversation', body: SECRET, url: `https://github.com/Team/widgets/pull/9#issuecomment-${id}` },
  });
  writePrivateJson(statePath, {
    last_successful_poll_at: '2026-10-06T20:59:30Z',
    jobs: {
      c: { rule: 'review', status: 'complete', started_at: '2026-10-06T20:40:00Z', finished_at: '2026-10-06T20:45:00Z', event: comment(11, 'alice'), events: [comment(10, 'bob'), comment(11, 'alice')] },
      v: { rule: 'review', status: 'pending', queued_at: '2026-10-06T20:50:00Z', event: { event: 'pull_request_changed', repository: 'Team/widgets', pull_request: { number: 9, author: 'bob', head_sha: 'a'.repeat(40), url: 'https://github.com/Team/widgets/pull/9' } } },
    },
  });
  const result = snapshot(home);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
  const triggers = result.activity.filter((item) => item.ref === 'PR #9').map((item) => [item.state, item.trigger]);
  assert.deepEqual(triggers, [
    ['waiting', { label: 'new version', actor: 'bob', url: `https://github.com/Team/widgets/pull/9/commits/${'a'.repeat(40)}`, count: 1 }],
    ['done', { label: 'comment', actor: 'alice', url: 'https://github.com/Team/widgets/pull/9#issuecomment-11', count: 2 }],
  ]);
});

test('deck shows retrying and finally failed runs without their error text', () => {
  const home = fakeHome();
  const statePath = path.join(home, 'Library', 'Application Support', 'Local Automation', 'github', 'state.json');
  const pr = (number, extra) => ({ rule: 'review', event: { event: 'pull_request_changed', repository: 'Team/widgets', pull_request: { number, url: `https://github.com/Team/widgets/pull/${number}` } }, ...extra });
  writePrivateJson(statePath, {
    last_successful_poll_at: '2026-10-06T20:59:30Z',
    jobs: {
      retry: pr(5, { status: 'failed_retryable', attempts: 1, queued_at: '2026-10-06T20:40:00Z', not_before: '2026-10-06T21:02:00Z', last_error: SECRET }),
      dead: pr(6, { status: 'failed_terminal', attempts: 3, started_at: '2026-10-06T20:30:00Z', finished_at: '2026-10-06T20:31:00Z', last_error: SECRET }),
    },
  });
  const result = snapshot(home);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
  const rows = Object.fromEntries(result.activity.map((item) => [item.ref, item]));
  assert.equal(rows['PR #5'].state, 'waiting');
  assert.equal(rows['PR #5'].reason, 'attempt 1 of 3 failed, retries in 2 min');
  assert.equal(rows['PR #6'].state, 'done');
  assert.deepEqual([rows['PR #6'].outcome, rows['PR #6'].tone], ['failed', 'bad']);
});

test('deck snapshot is unchanged when nothing happens, so the page does not re-render', () => {
  const home = fakeHome();
  assert.deepEqual(snapshot(home, NOW + 2_000), snapshot(home));
});

test('deck names handlers from static command arrays', () => {
  assert.deepEqual(describeHandler(['python3', '/x/project_worker.py']), { kind: 'other', label: 'project worker', about: ABOUT.other });
  assert.deepEqual(describeHandler(['/usr/bin/env', 'A=1', '/x/sync_thing.py']), { kind: 'other', label: 'sync thing', about: ABOUT.other });
});

test('deck describes generic handlers using only their connected GitHub events', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'deck-generic-'));
  writePrivateJson(path.join(home, 'Library', 'Application Support', 'Local Automation', 'github', 'config.json'), {
    rules: [
      { name: 'issue', event: 'issue_changed', repository: 'Team/widgets', command: ['node', '/x/dig-agent.mjs'] },
      { name: 'comment', event: 'issue_comment', repository: 'Team/widgets', command: ['node', '/x/dig-agent.mjs'] },
    ],
  });
  const result = collectSnapshot({
    home, launchctl: () => new Map(), whatsappStatus: () => null, captureStatus: () => null, slackStatus: () => null,
  });
  assert.equal(result.projects[0].handlers[0].about,
    'The GitHub runner queues a run of this program after matching a new issue, an issue content edit, or an issue comment.');
});

function request(port, { host = `127.0.0.1:${port}`, method = 'GET', pathname = '/api/snapshot' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: { Host: host } }, (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('deck server answers only loopback hosts and read requests', async () => {
  const server = createDeckServer({ collect: () => ({ ok: true }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const ok = await request(port);
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { ok: true });
    assert.match(ok.headers['content-security-policy'], /default-src 'none'/);
    assert.equal((await request(port, { host: `localhost:${port}`, pathname: '/' })).status, 200);
    assert.equal((await request(port, { host: 'evil.example' })).status, 403);
    assert.equal((await request(port, { host: `127.0.0.1.evil.example:${port}` })).status, 403);
    assert.equal((await request(port, { method: 'POST' })).status, 405);
    assert.equal((await request(port, { pathname: '/../snapshot.mjs' })).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(allowedHost(undefined, port), false);
});

test('a new stream shares any intervening change with existing viewers', async t => {
  let version = 1;
  const server = createDeckServer({ collect: () => ({ version }), pushMs: 60000 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/stream';
  const open = async () => (await fetch(url, { signal: AbortSignal.timeout(3000) })).body.getReader();
  const read = async reader => new TextDecoder().decode((await reader.read()).value);
  const first = await open();
  assert.match(await read(first), /"version":1/);
  version++;
  const second = await open();
  assert.match(await read(second), /"version":2/);
  assert.match(await read(first), /"version":2/);
});
