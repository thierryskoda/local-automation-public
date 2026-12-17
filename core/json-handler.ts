import path from 'node:path';
import type { Writable, Readable } from 'node:stream';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import os from 'node:os';

// Only a failure to start is safe to retry. Once started, an invalid or
// missing receipt leaves the outcome to the connector's reconciliation path.
export type Handler = { command: readonly string[]; cwd: string };
export type Limits = { handlerMilliseconds: number; handlerStdoutBytes: number };
type Failure = { status: 'failed'; code: string };
export type Receipt =
  | { status: 'running'; receipt: string; code?: string }
  | { status: 'busy' | 'complete' | 'failed'; receipt?: string; code?: string };
export type DriveReceipt = Receipt | { status: 'blocked'; receipt: string; code: string };
export type SheetsReceipt = Receipt | { status: 'superseded'; receipt?: string; code?: string };

// The executable must be absolute. Connectors can impose stricter argument rules.
export function isHandler(value: unknown): value is Handler {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join('\0') !== 'command\0cwd' ||
    !('command' in value) ||
    !('cwd' in value)
  )
    return false;
  const { command, cwd } = value;
  const valid = (s: unknown): s is string =>
    typeof s === 'string' && s.length <= 4096 && !/[\x00-\x1f\x7f]/.test(s);
  return (
    Array.isArray(command) &&
    command.length >= 1 &&
    command.length <= 20 &&
    Array.from(command).every(valid) &&
    path.isAbsolute(command[0]) &&
    valid(cwd) &&
    path.isAbsolute(cwd)
  );
}

export function runJsonHandler<T extends DriveReceipt | SheetsReceipt>(
  { command, cwd }: Handler,
  input: string,
  limits: Limits,
  {
    validate,
    startFailure,
    uncertain,
  }: { validate: (value: unknown) => T; startFailure: Failure; uncertain: Error },
): Promise<T | Failure> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessByStdio<Writable, Readable, null>;
    let settled = false;
    const chunks: Buffer[] = [];
    let bytes = 0;
    const finish = (...[result, error]: [T | Failure] | [null, Error]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result === null) reject(error);
      else resolve(result);
    };
    const stop = () => {
      if (settled) return;
      finish(null, uncertain);
      child?.kill('SIGKILL');
    };
    const timer = setTimeout(stop, limits.handlerMilliseconds);
    try {
      child = spawn(command[0], command.slice(1), {
        cwd,
        shell: false,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: {
          PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: os.userInfo().homedir,
        },
      });
    } catch {
      finish(startFailure);
      return;
    }
    child.on('error', () => (child.pid ? stop() : finish(startFailure)));
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > limits.handlerStdoutBytes) stop();
      else chunks.push(chunk);
    });
    child.stdin.on('error', () => {});
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(null, uncertain);
        return;
      }
      try {
        finish(validate(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      } catch {
        finish(null, uncertain);
      }
    });
    child.stdin.end(input + '\n');
  });
}
