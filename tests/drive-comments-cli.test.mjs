import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { commentsMain, commentsStatus, defaultCommentsPaths, installCommentsLaunchAgent, watchComments } from '../connectors/drive-comments/cli.mjs';
import { runMonitor } from '../connectors/drive-comments/monitor.mjs';
import { writePrivateJson } from '../core/private-state.mjs';

function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'comments-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = Object.fromEntries(['config', 'state', 'health'].map((name) => [`${name}Path`, path.join(directory, `${name}.json`)]));
  Object.assign(paths, { appDir: directory, lockPath: path.join(directory, 'run.lock'), watchLockPath: path.join(directory, 'watch.lock'),
    stdoutPath: path.join(directory, 'stdout.log'), stderrPath: path.join(directory, 'stderr.log'), plistPath: path.join(directory, 'LaunchAgents', 'comments.plist') });
  const config = { schemaVersion: 1, subscriptionId: 'project/comments', fileId: 'private-file-id', pollIntervalSeconds: 30,
    handler: { command: [process.execPath, '-e', 'console.log(JSON.stringify({status:"complete"}))'], cwd: directory } };
  const source = { fileId: config.fileId, comments: [] };
  const output = [];
  let reads = 0;
  const readerFactory = () => ({ readComments: async () => { reads++; return source; }, close() {} });
  const dependencies = { paths, readerFactory, readInput: () => config, write: (value) => output.push(value) };
  return { directory, config, source, paths, dependencies, output, reads: () => reads };
}

test('CLI configure/doctor/seed/status protects zero replay, safe status, private files and exact config', async (t) => {
  const f = fixture(t);
  await assert.rejects(commentsMain(['configure'], { ...f.dependencies, readInput: () => ({ ...f.config, extra: true }) }), { code: 'INVALID_DRIVE_COMMENTS_CONFIG' });
  await commentsMain(['configure'], f.dependencies);
  await assert.rejects(commentsMain(['configure'], f.dependencies), { code: 'DRIVE_COMMENTS_ALREADY_CONFIGURED' });
  await commentsMain(['doctor'], f.dependencies);
  assert.equal(existsSync(f.paths.statePath), false);
  assert.deepEqual(f.output.at(-1), { status: 'READY', code: 'DRIVE_COMMENTS_DOCTOR_OK', threadCount: 0 });
  await commentsMain(['seed'], f.dependencies); await commentsMain(['run'], f.dependencies);
  const reads = f.reads(); await commentsMain(['status'], f.dependencies);
  assert.equal(f.reads(), reads); assert.equal(f.output.at(-1).status, 'idle');
  assert.equal(JSON.stringify(f.output).includes('private-file-id'), false);
  assert.equal(statSync(f.paths.configPath).mode & 0o777, 0o600);
  assert.equal(path.basename(defaultCommentsPaths().appDir), 'drive-comments');
});

test('independent LaunchAgent command starts comments watcher and never the Sheets queue', async (t) => {
  const f = fixture(t); await commentsMain(['configure'], f.dependencies); await commentsMain(['seed'], f.dependencies);
  const calls = []; let installed = false;
  installCommentsLaunchAgent(f.paths, { nodePath: '/opt/node', repositoryRoot: '/safe/repo', uid: 502,
    launchctl: (args) => { calls.push(args); if (args[0] === 'bootstrap') installed = true; return { status: installed ? 0 : 1 }; } });
  const xml = readFileSync(f.paths.plistPath, 'utf8');
  assert.match(xml, /org\.localautomation\.local-automation\.drive-comments/);
  assert.match(xml, /<string>drive-comments<\/string><string>watch<\/string>/);
  assert.equal(xml.includes('<string>sheets</string>'), false);
  assert.deepEqual(calls[1], ['bootstrap', 'gui/502', f.paths.plistPath]);
});

test('watch freezes config until restart, reuses reader and records sanitized health', async (t) => {
  const f = fixture(t); await commentsMain(['configure'], f.dependencies); await commentsMain(['seed'], f.dependencies);
  const controller = new AbortController(); let ticks = 0; let handlers = 0;
  await watchComments({ paths: f.paths, readerFactory: f.dependencies.readerFactory, signal: controller.signal,
    run: async (options) => { ticks++;
      assert.equal(options.config.fileId, f.config.fileId);
      if (ticks === 1) writePrivateJson(f.paths.configPath, { ...f.config, fileId: 'another-private-file' });
      return runMonitor({ ...options, handle: () => { handlers++; return { status: 'complete' }; } });
    }, sleep: async () => { if (ticks === 2) controller.abort(); }, write: f.dependencies.write });
  assert.equal(handlers, 0); assert.equal(ticks, 2);
  writePrivateJson(f.paths.configPath, f.config);
  assert.equal(commentsStatus(f.paths).watcher.consecutiveFailures, 0);
  assert.equal(existsSync(f.paths.watchLockPath), false);
});
