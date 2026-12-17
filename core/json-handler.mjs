import { spawn } from 'node:child_process';
import os from 'node:os';

// Only a failure to start is safe to retry. Once started, an invalid or
// missing receipt leaves the outcome to the connector's reconciliation path.
export function runJsonHandler({ command, cwd }, input, limits, { validate, startFailure, uncertain }) {
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    const chunks = [];
    let bytes = 0;
    const finish = (result, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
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
        cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: os.userInfo().homedir },
      });
    } catch { finish(startFailure); return; }
    child.on('error', () => child.pid ? stop() : finish(startFailure));
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > limits.handlerStdoutBytes) stop();
      else chunks.push(chunk);
    });
    child.stdin.on('error', () => {});
    child.on('close', code => {
      if (settled) return;
      if (code !== 0) { finish(null, uncertain); return; }
      try { finish(validate(JSON.parse(Buffer.concat(chunks).toString('utf8')))); }
      catch { finish(null, uncertain); }
    });
    child.stdin.end(input + '\n');
  });
}
