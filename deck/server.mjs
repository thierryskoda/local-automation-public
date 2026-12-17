import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../core/errors.mjs';
import { collectSnapshot } from './snapshot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 7787;
const PUSH_MS = 2_000;
const KEEPALIVE_MS = 15_000;
const ASSETS = {
  '/': ['page.html', 'text/html; charset=utf-8'],
  '/deck.css': ['deck.css', 'text/css; charset=utf-8'],
  '/deck.js': ['deck.js', 'text/javascript; charset=utf-8'],
};
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export function allowedHost(hostHeader, port) {
  return hostHeader === `127.0.0.1:${port}` || hostHeader === `localhost:${port}`;
}

function send(response, status, type, body) {
  response.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type });
  response.end(body);
}

function safeSnapshot(collect) {
  try {
    return JSON.stringify(collect());
  } catch {
    return JSON.stringify({ error: 'DECK_SNAPSHOT_FAILED' });
  }
}

export function createDeckServer({ collect = () => collectSnapshot(), pushMs = PUSH_MS } = {}) {
  const streams = new Set();
  let last = null;
  let timer = null;

  function push() {
    const next = safeSnapshot(collect);
    if (next === last) return;
    last = next;
    for (const stream of streams) stream.write(`data: ${next}\n\n`);
  }

  function keepalive() {
    for (const stream of streams) stream.write(': keepalive\n\n');
  }

  const server = http.createServer((request, response) => {
    const port = server.address()?.port;
    if (!allowedHost(request.headers.host, port)) return send(response, 403, 'text/plain; charset=utf-8', 'Forbidden');
    if (request.method !== 'GET') return send(response, 405, 'text/plain; charset=utf-8', 'Method not allowed');
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname === '/api/snapshot') return send(response, 200, 'application/json; charset=utf-8', safeSnapshot(collect));
    if (pathname === '/api/stream') {
      response.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      push();
      response.write(`retry: 3000\ndata: ${last}\n\n`);
      streams.add(response);
      if (!timer) timer = { push: setInterval(push, pushMs), keepalive: setInterval(keepalive, KEEPALIVE_MS) };
      request.on('close', () => {
        streams.delete(response);
        if (streams.size === 0 && timer) {
          clearInterval(timer.push);
          clearInterval(timer.keepalive);
          timer = null;
        }
      });
      return undefined;
    }
    const asset = ASSETS[pathname];
    if (!asset) return send(response, 404, 'text/plain; charset=utf-8', 'Not found');
    return send(response, 200, asset[1], readFileSync(path.join(HERE, asset[0])));
  });
  server.on('close', () => {
    if (timer) {
      clearInterval(timer.push);
      clearInterval(timer.keepalive);
    }
    for (const stream of streams) stream.end();
  });
  return server;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

export async function deckMain(args) {
  let port = DEFAULT_PORT;
  let open = true;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--no-open') open = false;
    else if (args[index] === '--port' && /^[1-9][0-9]{0,4}$/.test(args[index + 1] || '') && Number(args[index + 1]) <= 65535) {
      port = Number(args[index + 1]);
      index += 1;
    } else {
      throw new AutomationError('UNKNOWN_ARGUMENT', 'Usage: deck [--port N] [--no-open]');
    }
  }
  const server = createDeckServer();
  let bound;
  try {
    bound = await listen(server, port);
  } catch (error) {
    throw new AutomationError('DECK_PORT_UNAVAILABLE', error?.code === 'EADDRINUSE' ? `Port ${port} is in use; pass --port N.` : 'The deck could not start its local server.');
  }
  const url = `http://127.0.0.1:${bound}/`;
  process.stdout.write(`${JSON.stringify({ status: 'SERVING', code: 'DECK_SERVING', url })}\n`);
  if (open) spawn('/usr/bin/open', [url], { stdio: 'ignore', detached: true }).unref();
}
