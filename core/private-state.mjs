import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { AutomationError } from './errors.mjs';

const MAX_PRIVATE_JSON_BYTES = 256 * 1024;

export function ensurePrivateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

export function writePrivateJson(filePath, value) {
  ensurePrivateDirectory(path.dirname(filePath));
  const temporaryPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  const descriptor = openSync(temporaryPath, 'wx', 0o600);
  try {
    writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8' });
  } finally {
    closeSync(descriptor);
  }
  chmodSync(temporaryPath, 0o600);
  renameSync(temporaryPath, filePath);
}

export function writePrivateText(filePath, text, mode = 0o600) {
  ensurePrivateDirectory(path.dirname(filePath));
  const temporaryPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(temporaryPath, text, { encoding: 'utf8', mode });
  chmodSync(temporaryPath, mode);
  renameSync(temporaryPath, filePath);
}

export function readPrivateJson(filePath, missingCode, maxBytes = MAX_PRIVATE_JSON_BYTES) {
  let text;
  try {
    const info = lstatSync(filePath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes || (info.mode & 0o077) !== 0) throw new Error('unsafe file');
    text = readFileSync(filePath, 'utf8');
  } catch {
    throw new AutomationError(missingCode, 'A required private runtime file is missing or unsafe.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new AutomationError(missingCode, 'A required private runtime file is not valid JSON.');
  }
}

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but this one (for example a sandboxed agent) may not signal it.
    return error?.code === 'EPERM';
  }
}

const UNREADABLE_LOCK_GRACE_MS = 10_000;

function readLock(filePath) {
  try { return JSON.parse(readFileSync(filePath, 'utf8')); } catch { return null; }
}

const FLOCK = 'import fcntl,sys\ntry:\n fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError:\n sys.exit(42)';

// Darwin flock is attached to the inherited open-file description, so Python can
// acquire it on fd 3 and exit while Node retains it. Keep the inode; unlinking a
// lock file while another process opens it would create two independent locks.
export function acquireFileLock(file) {
  ensurePrivateDirectory(path.dirname(file));
  const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('unsafe lock file');
    // Isolated mode prevents an untrusted working directory or PYTHONPATH from
    // replacing the standard-library fcntl module used to acquire the lock.
    const result = spawnSync('/usr/bin/python3', ['-I', '-c', FLOCK], {
      stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000,
    });
    if (result.status === 42) { closeSync(fd); return null; }
    if (result.error || result.status !== 0) throw new Error('flock unavailable');
    return () => closeSync(fd);
  } catch {
    closeSync(fd);
    throw new AutomationError('RUNTIME_LOCK_FAILED', 'File lock is unavailable.');
  }
}

// Keep the observed inode open so it cannot be recycled while we wait.
// Only stale cleaners need serialization. Once the observed owner is dead,
// no ordinary release can remove its file, and a replacement must be left alone.
function clearStaleLock(lockPath) {
  let fd;
  try {
    fd = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const observed = fstatSync(fd, { bigint: true });
    if (!observed.isFile()) return false;
    const owner = readLock(fd);
    if (owner === null ? Date.now() - Number(observed.mtimeMs) < UNREADABLE_LOCK_GRACE_MS
      : processAlive(owner.pid)) return false;
    const release = acquireFileLock(path.join(path.dirname(lockPath), '.recovery.flock'));
    if (!release) return false;
    try {
      const current = lstatSync(lockPath, { bigint: true });
      if (current.dev !== observed.dev || current.ino !== observed.ino) return false;
      unlinkSync(lockPath);
      return true;
    } finally { release(); }
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// The lock file appears fully written (hard link of a finished temp file), and release only
// removes a lock that still carries this holder's token.
export function acquireProcessLock(lockPath) {
  ensurePrivateDirectory(path.dirname(lockPath));
  const token = randomUUID();
  const temporaryPath = `${lockPath}.${token}.tmp`;
  try {
    writeFileSync(temporaryPath, `${JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() })}\n`, { mode: 0o600, flag: 'wx' });
  } catch {
    throw new AutomationError('RUNTIME_LOCK_FAILED', 'The runtime lock could not be created.');
  }
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(temporaryPath, lockPath);
        return () => {
          if (readLock(lockPath)?.token !== token) return;
          try { unlinkSync(lockPath); } catch {}
        };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw new AutomationError('RUNTIME_LOCK_FAILED', 'The runtime lock could not be created.');
      }
      if (!clearStaleLock(lockPath)) return null;
    }
    return null;
  } finally {
    try { unlinkSync(temporaryPath); } catch {}
  }
}
