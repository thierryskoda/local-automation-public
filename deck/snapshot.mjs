import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readPrivateJson } from '../core/private-state.mjs';
import { defaultCapturePaths, safeCaptureStatus } from '../connectors/whatsapp/capture-worker.mjs';
import { defaultMonitorPaths, safeStatus as whatsappSafeStatus } from '../connectors/whatsapp/monitor.mjs';
import { defaultMonitorPaths as defaultSlackPaths, safeStatus as slackSafeStatus } from '../connectors/slack/monitor.mjs';

const MAX_STATE_BYTES = 64 * 1024 * 1024;
const RUNNER_STALE_SECONDS = 300;
const RECENT_LIMIT = 12;
const MAX_ATTEMPTS = 3;
const PROBLEM_WINDOW_MS = 7 * 24 * 60 * 60_000;
const PROBLEM_STATES = new Set(['error', 'stale', 'off', 'warn']);
const SERVICE_SOURCES = { github: 'github', whatsapp: 'whatsapp', slack: 'slack' };
const GITHUB_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(pull|issues)\/[1-9][0-9]*(\/commits\/[0-9a-f]{40})?(#[A-Za-z0-9_-]+)?$/;
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REPOSITORY_SCOPE_RE = /^[A-Za-z0-9_.-]+\/(?:[A-Za-z0-9_.-]+|\*)$/;
const PROJECT_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const LABELS = {
  runner: 'org.localautomation.github-local-runner',
  watchdog: 'org.localautomation.github-local-runner-watchdog',
  whatsapp: 'org.localautomation.local-automation.whatsapp',
  capture: 'org.localautomation.local-automation.whatsapp-capture',
  slack: 'org.localautomation.local-automation.slack',
};

const EVENT_LABELS = {
  pull_request_changed: 'New pull request versions',
  pull_request_comment: 'Pull request comments',
  pull_request_check_failed: 'Failed pull request checks',
  pull_request_conflicted: 'Pull request merge conflicts',
  issue_changed: 'New and edited issues',
  issue_comment: 'Issue comments',
};

const EVENT_TRIGGERS = {
  pull_request_changed: ['a new pull request version'],
  pull_request_comment: ['a pull request comment'],
  pull_request_check_failed: ['a failed pull request check'],
  pull_request_conflicted: ['a pull request becomes conflicting'],
  issue_changed: ['a new issue', 'an issue content edit'],
  issue_comment: ['an issue comment'],
};

const EVENT_SHORT = {
  pull_request_changed: 'new version',
  pull_request_comment: 'comment',
  pull_request_check_failed: 'failed check',
  pull_request_conflicted: 'merge conflict',
  issue_changed: 'issue update',
  issue_comment: 'comment',
};

const COMMENT_KINDS = {
  conversation: 'comment',
  review: 'review comment',
  review_summary: 'review',
};

function subjectKey(job) {
  const first = Array.isArray(job?.events) && job.events.length ? job.events[0] : job?.event;
  const subject = first?.pull_request ?? first?.issue;
  return Number.isSafeInteger(subject?.number) && typeof first?.repository === 'string' ? `${first.repository}#${subject.number}` : null;
}

const OUTCOMES = {
  done: ['done', 'ok'],
  blocked: ['blocked', 'warn'],
  needs_decision: ['needs your decision', 'warn'],
  needs_new_head: ['waiting for a new push', 'warn'],
  failed: ['failed', 'bad'],
  started: ['started a Codex session', 'ok'],
  sent: ['sent to its Codex session', 'ok'],
  queued: ['queued for its Codex session', 'ok'],
  ignored: ['nothing to do', 'ok'],
  screened_out: ['stopped by the safety screen', 'warn'],
  uncertain: ['may not have reached Codex', 'bad'],
  verified_clean: ['PR clean after Codex session', 'ok'],
};

function seconds(fromIso, nowMs) {
  const at = Date.parse(fromIso);
  return Number.isFinite(at) ? Math.max(0, Math.round((nowMs - at) / 1000)) : null;
}

function iso(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

function ago(secondsValue) {
  if (secondsValue === null) return 'never';
  if (secondsValue < 60) return `${secondsValue}s ago`;
  if (secondsValue < 3600) return `${Math.round(secondsValue / 60)} min ago`;
  if (secondsValue < 172800) return `${Math.round(secondsValue / 3600)} h ago`;
  return `${Math.round(secondsValue / 86400)} days ago`;
}

function slug(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
}

function list(names) {
  const clean = names.filter((name) => typeof name === 'string' && /^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(name));
  if (clean.length <= 1) return clean.join('');
  return `${clean.slice(0, -1).join(', ')} or ${clean.at(-1)}`;
}

function phraseList(phrases) {
  if (phrases.length < 2) return phrases[0];
  return `${phrases.slice(0, -1).join(', ')}${phrases.length > 2 ? ',' : ''} or ${phrases.at(-1)}`;
}

function readLaunchctl() {
  const result = spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
  const agents = new Map();
  if (result.status === 0) {
    for (const line of result.stdout.split('\n').slice(1)) {
      const [pid, status, label] = line.split('\t');
      if (label) agents.set(label, { pid: /^[0-9]+$/.test(pid) ? Number(pid) : null, lastExit: Number(status) || 0 });
    }
  }
  for (const label of Object.values(LABELS)) {
    if (agents.has(label)) continue;
    const probe = spawnSync('/bin/launchctl', ['print', `gui/${process.getuid()}/${label}`], {
      timeout: 2_000, stdio: 'ignore',
    });
    if (probe.status === 0) agents.set(label, { pid: null, lastExit: 0 });
  }
  return agents;
}

function readJson(filePath) {
  return readPrivateJson(filePath, 'DECK_SOURCE_UNREADABLE', MAX_STATE_BYTES);
}

function readProjectAliases(base) {
  const filePath = path.join(base, 'deck', 'config.json');
  try {
    lstatSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return new Map();
    throw error;
  }
  const config = readPrivateJson(filePath, 'DECK_CONFIG_UNREADABLE', 16 * 1024);
  const aliases = config?.projectAliases;
  if (!config || Array.isArray(config) || Object.keys(config).length !== 1
    || !aliases || typeof aliases !== 'object' || Array.isArray(aliases)) {
    throw new Error('DECK_CONFIG_INVALID');
  }
  const entries = Object.entries(aliases);
  if (entries.length > 100 || entries.some(([source, target]) =>
    !PROJECT_ID_RE.test(source) || source.length > 64
    || typeof target !== 'string' || !PROJECT_ID_RE.test(target) || target.length > 64
    || source === target || Object.hasOwn(aliases, target))) {
    throw new Error('DECK_CONFIG_INVALID');
  }
  return new Map(entries);
}

function readGithubConfig(filePath) {
  try {
    const info = lstatSync(filePath);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid()
      || (info.mode & 0o022) !== 0 || info.size > 64 * 1024) throw new Error('unsafe config');
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    throw new Error('DECK_SOURCE_UNREADABLE');
  }
}

function githubPaths(home, base) {
  const plist = path.join(home, 'Library', 'LaunchAgents', `${LABELS.runner}.plist`);
  let configPath = path.join(base, 'github', 'config.json');
  if (existsSync(plist)) {
    const result = spawnSync('/usr/bin/plutil', ['-extract', 'ProgramArguments', 'json', '-o', '-', plist], {
      encoding: 'utf8', timeout: 5_000, maxBuffer: 16 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const args = result.status === 0 ? JSON.parse(result.stdout) : null;
      const index = Array.isArray(args) ? args.indexOf('--config') : -1;
      configPath = index > 0 && path.basename(args[1] || '') === 'runner.py' && args.includes('run')
        && typeof args[index + 1] === 'string' && path.isAbsolute(args[index + 1])
        && path.basename(args[index + 1]) === 'config.json' ? args[index + 1] : null;
    } catch {
      configPath = null;
    }
  }
  const currentState = path.join(base, 'github', 'state.json');
  const legacyState = path.join(home, 'Library', 'Application Support', 'GitHub Local Runner', 'state.json');
  return { configPath, statePath: existsSync(currentState) ? currentState : legacyState };
}

export const ABOUT = {
  review: 'When a pull request gets a new version or a follow-up comment, an AI reads the change and its linked issues, then posts one review on GitHub: approved, or what needs to change.',
  chat: 'The project handler checks the event and starts one visible Codex chat for its work.',
  notify: 'Shows a Mac notification with the chat name and how many new messages arrived. It never shows the messages themselves.',
  capture: 'Copies new messages from these chats, word for word, into the project’s private repository as unreviewed notes. It never commits, replies, or acts on them.',
  other: 'The GitHub runner starts this program for the events connected to it on the left.',
};

export function describeHandler(command) {
  const words = Array.isArray(command) ? command.map((part) => path.basename(String(part))) : [];
  const named = (kind, label) => ({ kind, label, about: ABOUT[kind] });
  if (words.includes('review-pr')) return named('review', 'AI pull request review');
  if (Array.isArray(command) && command.some((part) => String(part).includes('/scripts/agent-jobs/'))) return named('chat', 'Codex project job');
  const program = words.find((word) => !['env', 'python3', 'node', 'bash', 'sh'].includes(word) && !word.includes('=')) || 'handler';
  return named('other', program.replace(/\.(py|mjs|js|sh)$/, '').replace(/[_-]+/g, ' '));
}

function describeInput(rule) {
  const actors = list(rule.actors || []);
  const prAuthors = list(rule.pull_request_authors || []);
  const issueAuthors = list(rule.issue_authors || []);
  const detail = [
    prAuthors && `on PRs by ${prAuthors}`,
    issueAuthors && `on issues by ${issueAuthors}`,
    actors && (typeof rule.event === 'string' && rule.event.endsWith('_comment') ? `comments from ${actors}` : `when ${actors} acts`),
  ].filter(Boolean).join(', ');
  return { label: EVENT_LABELS[rule.event] || String(rule.event).replace(/_/g, ' '), detail: detail || 'from anyone' };
}

function describeRuleFilters(rule) {
  const parts = [];
  if (Array.isArray(rule.actors)) parts.push(`actors: ${list(rule.actors) || 'none'}`);
  if (Array.isArray(rule.pull_request_authors)) parts.push(`PR authors: ${list(rule.pull_request_authors) || 'none'}`);
  if (Array.isArray(rule.issue_authors)) parts.push(`issue authors: ${list(rule.issue_authors) || 'none'}`);
  if (typeof rule.event === 'string' && rule.event.startsWith('pull_request_')) parts.push(rule.include_drafts ? 'drafts included' : 'drafts excluded');
  if (rule.mention_only) parts.push('mentions only');
  if (rule.coalesce_group) parts.push(`coalesces: ${rule.coalesce_group}`);
  return parts.join(' · ') || 'no extra filters';
}

function jobReference(event) {
  const subject = event?.pull_request ?? event?.issue;
  const number = Number.isSafeInteger(subject?.number) && subject.number > 0 ? subject.number : null;
  const url = typeof subject?.url === 'string' && GITHUB_URL_RE.test(subject.url) ? subject.url : null;
  if (number === null) return { ref: null, url: null };
  return { ref: `${event.pull_request ? 'PR' : 'Issue'} #${number}`, url };
}

export function decisionUrl(job) {
  if (job?.outcome_status !== 'needs_decision') return null;
  const event = job.event ?? {};
  const repository = event.repository;
  const subject = event.pull_request ?? event.issue;
  if (typeof repository !== 'string' || repository.match(REPOSITORY_RE)?.[0] !== repository
      || !Number.isSafeInteger(subject?.number) || subject.number <= 0 || typeof job.decision_url !== 'string') return null;
  const route = event.pull_request ? 'pull' : 'issues';
  const prefix = `https://github.com/${repository}/${route}/${subject.number}#`;
  const anchor = job.decision_url.startsWith(prefix) ? job.decision_url.slice(prefix.length) : '';
  const pattern = event.pull_request ? /^(issuecomment-[1-9][0-9]*|discussion_r[1-9][0-9]*|pullrequestreview-[1-9][0-9]*)$/ : /^issuecomment-[1-9][0-9]*$/;
  return anchor.match(pattern)?.[0] === anchor ? job.decision_url : null;
}

function attentionIsCurrent(job, jobs) {
  if (job.attention_retired === true) return false;
  const identity = (item) => {
    const event = item.event ?? {};
    const kind = event.pull_request ? 'pull_request' : 'issue';
    const number = event[kind]?.number;
    if (!REPOSITORY_RE.test(event.repository ?? '') || !Number.isSafeInteger(number) || number <= 0) return null;
    return JSON.stringify([event.repository, kind, number]);
  };
  const key = identity(job);
  if (key === null) return true;
  const head = job.event?.pull_request?.head_sha;
  return !jobs.some((candidate) => {
    if (candidate === job || identity(candidate) !== key) return false;
    const candidateHead = candidate.event?.pull_request?.head_sha;
    if (head && candidateHead && head !== candidateHead && (candidate.queued_at ?? '') >= (job.queued_at ?? '')) return true;
    const newer = (candidate.finished_at ?? '') > (job.finished_at ?? '')
      || ((candidate.finished_at ?? '') === (job.finished_at ?? '') && (candidate.queued_at ?? '') > (job.queued_at ?? ''));
    return candidateHead === head && candidate.rule === job.rule && candidate.status === 'complete' && newer;
  });
}

function login(value) {
  return typeof value === 'string' && /^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(value) ? value : null;
}

function jobTrigger(job) {
  const events = Array.isArray(job.events) && job.events.length ? job.events : [job.event];
  const last = events.at(-1) ?? {};
  let label = EVENT_SHORT[last.event] ?? 'event';
  let url = null;
  if (last.comment) {
    label = COMMENT_KINDS[last.comment.kind] ?? 'comment';
    url = typeof last.comment.url === 'string' && GITHUB_URL_RE.test(last.comment.url) ? last.comment.url : null;
  } else if (last.event === 'pull_request_changed' && /^[0-9a-f]{40}$/.test(last.pull_request?.head_sha || '') && REPOSITORY_RE.test(last.repository || '')) {
    url = `https://github.com/${last.repository}/pull/${last.pull_request.number}/commits/${last.pull_request.head_sha}`;
  }
  const actor = login(last.actor) ?? (last.comment ? null : login((last.pull_request ?? last.issue)?.author));
  return { label, actor, url: url && GITHUB_URL_RE.test(url) ? url : null, count: events.length };
}

class Board {
  constructor(aliases = new Map()) {
    this.aliases = aliases;
    this.projects = new Map();
  }

  project(name) {
    const sourceId = slug(name);
    const id = this.aliases.get(sourceId) ?? sourceId;
    if (!this.projects.has(id)) this.projects.set(id, { id, name: id === sourceId ? name : id, inputs: new Map(), handlers: new Map(), rules: [] });
    return this.projects.get(id);
  }

  handler(project, id, fields) {
    if (!project.handlers.has(id)) {
      project.handlers.set(id, { id, ...fields, running: [], waiting: 0, last: null, attention: null });
    }
    return project.handlers.get(id);
  }

  connect(project, input, handlerId) {
    const existing = project.inputs.get(input.id) ?? { ...input, handlers: [] };
    if (!existing.handlers.includes(handlerId)) existing.handlers.push(handlerId);
    project.inputs.set(input.id, existing);
  }

  toJSON() {
    return [...this.projects.values()].map((project) => ({
      id: project.id,
      name: project.name,
      inputs: [...project.inputs.values()],
      handlers: [...project.handlers.values()],
      rules: project.rules,
    }));
  }
}

function addGithub({ board, services, activity, nowMs, home, base, agents }) {
  const runnerAgent = agents.get(LABELS.runner);
  const { configPath, statePath } = githubPaths(home, base);
  let config;
  try {
    config = readGithubConfig(configPath);
  } catch {
    if (runnerAgent) services.push({ id: 'github', name: 'GitHub runner', state: 'error', detail: 'cannot read its configuration' });
    return new Map();
  }
  const rules = new Map();
  const otherEvents = new Map();
  for (const rule of Array.isArray(config.rules) ? config.rules : []) {
    if (!rule || typeof rule.name !== 'string' || !REPOSITORY_SCOPE_RE.test(rule.repository || '')) continue;
    const repositoryName = rule.repository.split('/')[1];
    const projectFolder = typeof rule.working_directory === 'string' && path.isAbsolute(rule.working_directory)
      && existsSync(rule.working_directory) ? path.basename(rule.working_directory) : null;
    const project = board.project(repositoryName === '*' ? rule.repository.split('/')[0] : projectFolder || repositoryName);
    const handlerFields = describeHandler(rule.command);
    const handlerId = `${project.id}:${handlerFields.kind}:${rule.coalesce_group || handlerFields.label}`;
    const handler = board.handler(project, handlerId, handlerFields);
    if (handler.kind === 'other' && EVENT_TRIGGERS[rule.event]) {
      const events = otherEvents.get(handler) ?? new Set();
      events.add(rule.event);
      otherEvents.set(handler, events);
    }
    const input = describeInput(rule);
    const inputId = `${project.id}:github:${rule.event}:${input.detail}`;
    const label = project.id === slug(repositoryName) ? input.label : `${repositoryName === '*' ? rule.repository : repositoryName}: ${input.label}`;
    board.connect(project, { id: inputId, source: 'github', label, detail: input.detail }, handlerId);
    // Show only a static source-file path. Other command arguments can contain private configuration.
    const handlerPath = Array.isArray(rule.command)
      ? rule.command.find((part) => typeof part === 'string' && path.isAbsolute(part) && /\.(?:py|mjs|js|sh)$/.test(part)) ?? null
      : null;
    const ruleInfo = {
      name: rule.name, repository: rule.repository, event: rule.event,
      filters: describeRuleFilters(rule), workingDirectory: rule.working_directory || null,
      handlerPath, handlerId, running: 0, waiting: 0, last: null,
    };
    project.rules.push(ruleInfo);
    rules.set(rule.name, { project, repository: rule.repository, handlerId, inputId, ruleInfo });
  }
  for (const [handler, events] of otherEvents) {
    handler.about = `The GitHub runner queues a run of this program after matching ${phraseList([...events].flatMap((event) => EVENT_TRIGGERS[event]))}.`;
  }

  let state = null;
  try {
    state = readJson(statePath);
  } catch {
    state = null;
  }
  const jobs = state && typeof state.jobs === 'object' && state.jobs ? Object.values(state.jobs) : [];
  let running = 0;
  let lastBeat = iso(state?.last_successful_poll_at);
  const slots = Number.isSafeInteger(config.max_parallel_jobs) && config.max_parallel_jobs > 0 ? config.max_parallel_jobs : 1;
  const busySubjects = new Set(jobs.filter((job) => job?.status === 'running').map(subjectKey).filter(Boolean));
  const runningTotal = jobs.filter((job) => job?.status === 'running').length;
  for (const job of jobs) {
    const rule = rules.get(job?.rule);
    if (!rule) continue;
    const handler = rule.project.handlers.get(rule.handlerId);
    const { ref, url } = jobReference(job.event);
    const base = { project: rule.project.name, handler: handler.label, handlerId: rule.handlerId, ref, url, trigger: jobTrigger(job), threadId: null };
    if (job.status === 'running') {
      running += 1;
      rule.ruleInfo.running += 1;
      const since = iso(job.started_at);
      handler.running.push({ input: rule.inputId, ref, url, since });
      activity.push({ ...base, state: 'running', at: since, since, phase: null });
    } else if (job.status === 'pending' || job.status === 'failed_retryable') {
      handler.waiting += 1;
      rule.ruleInfo.waiting += 1;
      const notBefore = Date.parse(job.not_before ?? job.queued_at);
      let reason;
      if (Number.isFinite(notBefore) && notBefore > nowMs) {
        reason = `${job.status === 'failed_retryable' ? 'retries' : 'starts'} in ${Math.max(1, Math.ceil((notBefore - nowMs) / 60_000))} min`;
      } else if (busySubjects.has(subjectKey(job))) {
        reason = `waits for the running job on ${ref ?? 'this item'}`;
      } else if (runningTotal >= slots) {
        reason = 'waits for a free slot';
      } else {
        reason = 'starts on the next check';
      }
      if (job.status === 'failed_retryable') {
        const attempts = Number.isSafeInteger(job.attempts) ? job.attempts : 1;
        reason = `attempt ${attempts} of ${MAX_ATTEMPTS} failed, ${reason.replace(/^starts/, 'retries')}`;
      }
      const since = iso(job.queued_at);
      activity.push({ ...base, state: 'waiting', at: since, since, reason, tone: job.status === 'failed_retryable' ? 'warn' : undefined });
    } else if (job.status === 'complete' || job.status === 'failed_terminal') {
      const outcome = job.status === 'failed_terminal' ? 'failed' : job.outcome_status || 'done';
      const current = attentionIsCurrent(job, jobs);
      const questionUrl = current ? decisionUrl(job) : null;
      const outcomeLabel = outcome === 'needs_decision' && !current ? 'earlier decision request' : OUTCOMES[outcome]?.[0] ?? outcome;
      const tone = outcome === 'needs_decision' && !current ? 'ok' : OUTCOMES[outcome]?.[1] ?? 'warn';
      const finishedAt = iso(job.finished_at);
      if (finishedAt && (!lastBeat || finishedAt > lastBeat)) lastBeat = finishedAt;
      if (finishedAt && (!handler.last || finishedAt > handler.last.at)) handler.last = { at: finishedAt, outcome: outcomeLabel, tone };
      if (finishedAt && (!rule.ruleInfo.last || finishedAt > rule.ruleInfo.last.at)) rule.ruleInfo.last = { at: finishedAt, outcome: outcomeLabel };
      if (finishedAt) {
        activity.push({
          ...base, url: questionUrl ?? base.url, state: 'done', at: finishedAt,
          outcome: outcomeLabel, tone,
          durationSeconds: seconds(job.started_at, Date.parse(finishedAt)),
        });
      }
    }
  }

  if (runnerAgent || state) {
    const age = seconds(lastBeat, nowMs);
    const watchdogOff = !agents.get(LABELS.watchdog);
    let serviceState = 'ok';
    if (!runnerAgent) serviceState = 'off';
    else if (running > 0) serviceState = 'busy';
    else if (age === null || age > RUNNER_STALE_SECONDS) serviceState = 'stale';
    const detail = !runnerAgent ? 'not loaded in launchd' : `last successful check ${ago(age)}${watchdogOff ? ', watchdog off' : ''}`;
    services.push({ id: 'github', name: 'GitHub runner', state: watchdogOff && serviceState === 'ok' ? 'warn' : serviceState, detail });
  }
  return { rules, runner: state ? { slots, running: runningTotal } : null };
}

function whatsappCoverage(status, lastPartialAt, nowMs) {
  const lastFull = `last full check ${ago(status.heartbeatAgeSeconds)}`;
  if (status.status === 'BLOCKED') return { state: 'error', detail: `blocked, ${lastFull}` };
  if (status.status === 'STALE') return { state: 'stale', detail: `stale, ${lastFull}` };
  if (status.status !== 'PARTIAL') return null;
  const partialAge = seconds(lastPartialAt, nowMs);
  const fresh = partialAge !== null && partialAge <= 3 * status.intervalSeconds;
  return {
    state: fresh ? 'warn' : 'stale',
    detail: fresh
      ? `partial coverage, checked ${ago(partialAge)}, ${lastFull}`
      : `partial coverage stale, last partial check ${ago(partialAge)}, ${lastFull}`,
  };
}

function addWhatsapp({ board, services, sourceProblems, agents, whatsappStatus, captureStatus, nowMs }) {
  const monitorAgent = agents.get(LABELS.whatsapp);
  const captureAgent = agents.get(LABELS.capture);
  let monitor = null;
  try {
    monitor = whatsappStatus();
  } catch { /* An unreadable status cannot establish notification bindings. */ }
  let capture = null;
  try {
    capture = captureStatus();
  } catch { /* An unreadable status cannot establish capture bindings. */ }
  if (!monitor && monitorAgent) sourceProblems.push('WhatsApp notifications: status unavailable');
  const captureCoverage = capture && whatsappCoverage(capture, capture.lastPartialCaptureAt, nowMs);
  const captureAttention = !captureAgent ? 'not loaded in launchd' : captureCoverage?.detail ?? null;
  if (!capture && captureAgent) {
    sourceProblems.push('WhatsApp capture: status unavailable');
  } else if (capture && !monitor) {
    const captureDetail = captureAttention ?? `last full check ${ago(capture.heartbeatAgeSeconds ?? null)}`;
    sourceProblems.push(`WhatsApp capture: ${captureDetail}`);
  }
  if (monitor) {
    const monitorCoverage = whatsappCoverage(monitor, monitor.lastPartialPollAt, nowMs);
    const monitorDetail = monitorCoverage?.detail ?? `checked ${ago(monitor.heartbeatAgeSeconds)}`;
    const failedAlerts = monitor.failedEventCount > 0 ? `, ${monitor.failedEventCount} alerts failed` : '';
    services.push({
      id: 'whatsapp', name: 'WhatsApp',
      state: !monitorAgent ? 'off' : monitorCoverage?.state ?? (monitor.healthy ? 'ok' : 'stale'),
      detail: !monitorAgent ? 'not loaded in launchd' : monitorDetail + failedAlerts,
    });
    const captured = new Set(Array.isArray(capture?.subscriptions) ? capture.subscriptions : []);
    for (const subscription of monitor.subscriptions || []) {
      const [namespace] = String(subscription.subscriptionId).split('/');
      const project = board.project(namespace);
      const label = typeof subscription.displayName === 'string' ? subscription.displayName.slice(0, 60) : 'WhatsApp chat';
      const inputId = `${project.id}:whatsapp:${subscription.subscriptionId}`;
      board.handler(project, `${project.id}:notify`, { kind: 'notify', label: 'Mac notification', about: ABOUT.notify });
      board.connect(project, { id: inputId, source: 'whatsapp', label, detail: 'new messages' }, `${project.id}:notify`);
      if (captured.has(subscription.subscriptionId)) {
        const handler = board.handler(project, `${project.id}:capture`, { kind: 'capture', label: 'Saves raw messages', about: ABOUT.capture });
        handler.attention = captureAttention;
        board.connect(project, { id: inputId, source: 'whatsapp', label, detail: 'new messages' }, `${project.id}:capture`);
      }
    }
  }
}

function addSlack({ board, services, agents, slackStatus }) {
  const agent = agents.get(LABELS.slack);
  let monitor = null;
  try {
    monitor = slackStatus();
  } catch (error) {
    if (agent) services.push({ id: 'slack', name: 'Slack', state: 'error', detail: `cannot read its state (${safeCode(error)})` });
    return;
  }
  if (!monitor) return;
  const state = monitor.healthy ? 'ok' : !agent ? 'off' : 'stale';
  const detail = !agent && !monitor.healthy ? 'not loaded in launchd' : monitor.failedEventCount > 0
    ? `checked ${ago(monitor.heartbeatAgeSeconds)}, ${monitor.failedEventCount} alerts failed`
    : `checked ${ago(monitor.heartbeatAgeSeconds)}`;
  services.push({ id: 'slack', name: 'Slack', state, detail });
  const chatMode = monitor.delivery === 'handler';
  for (const subscription of monitor.subscriptions || []) {
    const [namespace] = String(subscription.subscriptionId).split('/');
    const project = board.project(namespace === 'slack' ? 'Slack' : namespace);
    const inputId = `${project.id}:slack:${subscription.subscriptionId}`;
    const label = typeof subscription.displayName === 'string' ? subscription.displayName.slice(0, 60) : 'Slack conversation';
    const handler = board.handler(project, `${project.id}:slack-${chatMode ? 'chat' : 'notify'}`, chatMode
      ? { kind: 'chat', label: 'Codex project job', about: ABOUT.chat }
      : { kind: 'notify', label: 'Mac notification', about: ABOUT.notify });
    board.connect(project, { id: inputId, source: 'slack', label, detail: 'new messages' }, handler.id);
  }
  for (const delivery of monitor.recentDeliveries || []) {
    const [namespace] = String(delivery.subscriptionId).split('/');
    const project = board.projects.get(slug(namespace === 'slack' ? 'Slack' : namespace));
    const handler = project?.handlers.get(`${project.id}:slack-${chatMode ? 'chat' : 'notify'}`);
    const at = iso(delivery.deliveredAt);
    if (handler && at && (!handler.last || at > handler.last.at)) {
      handler.last = { at, outcome: chatMode ? 'handed to project handler' : 'notified', tone: 'ok' };
    }
  }
}

function safeCode(error) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code) ? error.code : 'UNREADABLE';
}

export function collectSnapshot({
  home = os.homedir(),
  nowMs = Date.now(),
  launchctl = readLaunchctl,
  whatsappStatus = () => whatsappSafeStatus(defaultMonitorPaths()),
  captureStatus = () => safeCaptureStatus(defaultCapturePaths()),
  slackStatus = () => slackSafeStatus(defaultSlackPaths()),
} = {}) {
  const base = path.join(home, 'Library', 'Application Support', 'Local Automation');
  const agents = launchctl();
  const board = new Board(readProjectAliases(base));
  const services = [];
  const sourceProblems = [];
  const activity = [];
  const { runner } = addGithub({ board, services, activity, nowMs, home, base, agents });
  addWhatsapp({ board, services, sourceProblems, agents, whatsappStatus, captureStatus, nowMs });
  addSlack({ board, services, agents, slackStatus });
  const projects = board.toJSON().sort((a, b) => a.name.localeCompare(b.name));
  for (const project of projects) {
    for (const handler of project.handlers) {
      handler.running.sort((a, b) => String(a.since).localeCompare(String(b.since)));
    }
    project.problems = services
      .filter((service) => PROBLEM_STATES.has(service.state) && SERVICE_SOURCES[service.id] && project.inputs.some((input) => input.source === SERVICE_SOURCES[service.id]))
      .map((service) => `${service.name}: ${service.detail}`);
  }
  const allHandlers = projects.flatMap((project) => project.handlers);
  return {
    running: allHandlers.reduce((sum, handler) => sum + handler.running.length, 0),
    waiting: allHandlers.reduce((sum, handler) => sum + handler.waiting, 0),
    runner,
    sourceProblems,
    projects,
    activity: recentActivity(activity, nowMs),
  };
}

export function recentActivity(activity, nowMs) {
  const byStart = (a, b) => String(a.since).localeCompare(String(b.since));
  const running = activity.filter((item) => item.state === 'running').sort(byStart);
  const waiting = activity.filter((item) => item.state === 'waiting').sort(byStart);
  const done = activity.filter((item) => item.state === 'done').sort((a, b) => b.at.localeCompare(a.at));
  const keep = new Set(done.slice(0, RECENT_LIMIT));
  for (const item of done) {
    if (item.tone !== 'ok' && nowMs - Date.parse(item.at) <= PROBLEM_WINDOW_MS) keep.add(item);
  }
  return [...running, ...waiting, ...done.filter((item) => keep.has(item))];
}
