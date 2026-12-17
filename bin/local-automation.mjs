#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../core/errors.mjs';
import { LocalStoreError } from '../connectors/whatsapp/local-store.mjs';
import { SlackClientError } from '../connectors/slack/client.mjs';
import { main as slackMain } from '../connectors/slack/monitor.mjs';
import { conversationMain } from '../connectors/slack/conversation-cli.mjs';
import { main as whatsappMain } from '../connectors/whatsapp/monitor.mjs';
import { captureMain } from '../connectors/whatsapp/capture-worker.mjs';
import { chatMain } from '../agents/cli.mjs';
import { sessionMain } from '../agents/session-cli.mjs';
import { deckMain } from '../deck/server.mjs';
import { sheetsMain } from '../connectors/sheets/cli.mjs';
import { commentsMain } from '../connectors/drive-comments/cli.mjs';
import { gmailMain } from '../connectors/gmail/cli.mjs';
import { supervisorMain } from '../supervisor/cli.mjs';
import { triggersMain } from '../triggers/cli.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function resolveGithubConfig(args) {
  if (args.includes('--config')) return args;
  const home = process.env.HOME || '';
  const candidates = [
    path.join(REPO_ROOT, 'connectors', 'github', 'config.json'),
    path.join(home, 'Library', 'Application Support', 'Local Automation', 'github', 'config.json'),
    path.join(home, 'Library', 'Application Support', 'GitHub Local Runner', 'config.json'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return ['--config', candidate, ...args];
    }
  }
  return args;
}

export async function githubMain(args) {
  const [subcommand, ...rest] = args;
  let script;
  let scriptArgs;

  if (subcommand === 'watchdog') {
    script = path.join(REPO_ROOT, 'connectors', 'github', 'watchdog.py');
    scriptArgs = resolveGithubConfig(rest);
  } else if (subcommand === 'install') {
    script = path.join(REPO_ROOT, 'connectors', 'github', 'install.py');
    scriptArgs = resolveGithubConfig(rest);
  } else {
    script = path.join(REPO_ROOT, 'connectors', 'github', 'runner.py');
    scriptArgs = resolveGithubConfig(args);
  }

  const result = spawnSync('python3', [script, ...scriptArgs], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 0;
}

async function main() {
  const [connector, ...args] = process.argv.slice(2);
  if (!connector || !['whatsapp', 'github', 'slack', 'chat', 'deck', 'sheets', 'drive-comments', 'gmail', 'supervisor', 'sessions', 'triggers'].includes(connector)) {
    throw new AutomationError('UNKNOWN_CONNECTOR', 'Specify a valid command: whatsapp, github, slack, chat, deck, sheets, drive-comments, gmail, supervisor, sessions, or triggers.');
  }

  if (connector === 'triggers') {
    await triggersMain(args);
    return;
  }

  if (connector === 'sessions') {
    await sessionMain(args);
    return;
  }

  if (connector === 'supervisor') {
    await supervisorMain(args);
    return;
  }

  if (connector === 'gmail') {
    await gmailMain(args);
    return;
  }

  if (connector === 'drive-comments') {
    await commentsMain(args);
    return;
  }

  if (connector === 'sheets') {
    await sheetsMain(args);
    return;
  }

  if (connector === 'deck') {
    await deckMain(args);
    return;
  }

  if (connector === 'chat') {
    await chatMain(args);
    return;
  }

  if (connector === 'github') {
    await githubMain(args);
    return;
  }

  if (connector === 'slack') {
    if (args[0] === '--instance') await conversationMain(args);
    else await slackMain(args);
    return;
  }

  if (args[0] === 'capture') { await captureMain(args.slice(1)); return; }
  await whatsappMain(args);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const known = error instanceof AutomationError || error instanceof LocalStoreError || error instanceof SlackClientError;
    process.stdout.write(`${JSON.stringify({ status: 'BLOCKED', code: error?.code || 'LOCAL_AUTOMATION_FAILED', message: known ? error.message : 'Local Automation failed safely.' })}\n`);
    process.exitCode = 1;
  });
}
