import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { AutomationError } from '../core/errors.mjs';
import { CLAUDE_EFFORTS } from '../agents/claude-agent.mjs';

// One private file lists every trigger a person runs on this Mac: what to watch,
// and which recipe prompt to start in which app. An agent edits a draft anywhere and
// installs it with `triggers config set`, which validates before anything runs.
export const TRIGGERS_SCHEMA = 'local-automation-triggers/v1';
export const DEFAULT_TRIGGERS_DIR = path.join(process.env.HOME || '', 'Library',
  'Application Support', 'Local Automation', 'triggers');

const ID = /^[a-z][a-z0-9-]{1,40}$/;
const ORG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const TEAM = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/;
const MODEL = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const CODEX_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
export const PLACEHOLDERS = new Set(['url', 'repo', 'number', 'requested']);
const MAX_PROMPT_BYTES = 16 * 1024;

function fail(message) {
  throw new AutomationError('TRIGGERS_CONFIG_INVALID', message);
}

function exactKeys(value, allowed, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${where} must be an object.`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${where} has an unknown field: ${key}.`);
}

function stringList(value, pattern, where, { min = 0, max = 50 } = {}) {
  if (value === undefined && min === 0) return [];
  if (!Array.isArray(value) || value.length < min || value.length > max
      || value.some((item) => typeof item !== 'string' || !pattern.test(item))
      || new Set(value.map((item) => item.toLowerCase())).size !== value.length) {
    fail(`${where} must be a list of ${min ? 'at least one ' : ''}distinct valid names.`);
  }
  return value;
}

function checkTemplate(template, where, maxBytes) {
  if (typeof template !== 'string' || !template.trim() || Buffer.byteLength(template) > maxBytes
      || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(template)) {
    fail(`${where} must be non-empty text under ${maxBytes} bytes.`);
  }
  for (const [, name] of template.matchAll(/\{([^{}]*)\}/g)) {
    if (!PLACEHOLDERS.has(name)) fail(`${where} uses an unknown placeholder {${name}}.`);
  }
}

export function renderTemplate(template, values) {
  return template.replace(/\{(url|repo|number|requested)\}/g, (_, name) => String(values[name]));
}

function validateMatch(match, where) {
  exactKeys(match, ['kind', 'orgs', 'teams', 'include_drafts', 'exclude_authors'], where);
  if (match.kind !== 'review_requested') fail(`${where}.kind must be review_requested.`);
  stringList(match.orgs, ORG, `${where}.orgs`, { min: 1, max: 10 });
  stringList(match.teams, TEAM, `${where}.teams`);
  stringList(match.exclude_authors, LOGIN, `${where}.exclude_authors`);
  if (match.include_drafts !== undefined && typeof match.include_drafts !== 'boolean') {
    fail(`${where}.include_drafts must be true or false.`);
  }
}

function validateRun(run, where) {
  exactKeys(run, ['app', 'cwd', 'model', 'reasoning', 'name', 'prompt', 'timeout_minutes'], where);
  if (!['codex', 'claude'].includes(run.app)) fail(`${where}.app must be codex or claude.`);
  let canonical = null;
  try { canonical = statSync(run.cwd).isDirectory() ? realpathSync(run.cwd) : null; } catch { canonical = null; }
  if (typeof run.cwd !== 'string' || !path.isAbsolute(run.cwd) || canonical !== run.cwd) {
    fail(`${where}.cwd must be an existing canonical absolute directory.`);
  }
  if (typeof run.model !== 'string' || !MODEL.test(run.model)) fail(`${where}.model must name a model.`);
  const efforts = run.app === 'claude' ? CLAUDE_EFFORTS : CODEX_EFFORTS;
  if (!efforts.has(run.reasoning)) fail(`${where}.reasoning must be one of ${[...efforts].join(', ')}.`);
  checkTemplate(run.name, `${where}.name`, 80);
  checkTemplate(run.prompt, `${where}.prompt`, MAX_PROMPT_BYTES);
  if (run.timeout_minutes !== undefined && (!Number.isSafeInteger(run.timeout_minutes)
      || run.timeout_minutes < 0 || run.timeout_minutes > 24 * 60)) {
    fail(`${where}.timeout_minutes must be 0 (no deadline) to 1440.`);
  }
}

export function validateTriggers(config) {
  exactKeys(config, ['schema', 'triggers'], 'The triggers file');
  if (config.schema !== TRIGGERS_SCHEMA) fail(`The triggers file schema must be ${TRIGGERS_SCHEMA}.`);
  if (!Array.isArray(config.triggers) || config.triggers.length > 50) fail('triggers must be a list of at most 50.');
  const ids = new Set();
  config.triggers.forEach((trigger, index) => {
    const where = `triggers[${index}]`;
    exactKeys(trigger, ['id', 'enabled', 'source', 'match', 'run'], where);
    if (typeof trigger.id !== 'string' || !ID.test(trigger.id)) fail(`${where}.id must be lowercase letters, digits and dashes.`);
    if (ids.has(trigger.id)) fail(`${where}.id is duplicated: ${trigger.id}.`);
    ids.add(trigger.id);
    if (typeof trigger.enabled !== 'boolean') fail(`${where}.enabled must be true or false.`);
    if (trigger.source !== 'github') fail(`${where}.source must be github.`);
    validateMatch(trigger.match, `${where}.match`);
    validateRun(trigger.run, `${where}.run`);
  });
  return config;
}

// A changed filter starts that trigger again from "now", so pending matches that the
// old filter skipped do not all fire at once.
export function matchFingerprint(trigger) {
  const { match } = trigger;
  const normalized = {
    source: trigger.source, kind: match.kind,
    orgs: [...match.orgs].map((item) => item.toLowerCase()).sort(),
    teams: [...(match.teams ?? [])].map((item) => item.toLowerCase()).sort(),
    include_drafts: match.include_drafts === true,
    exclude_authors: [...(match.exclude_authors ?? [])].map((item) => item.toLowerCase()).sort(),
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16);
}
