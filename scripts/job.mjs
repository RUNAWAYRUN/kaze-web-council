import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { askCouncil } from './council.mjs';

const schema = 'kaze-web-council.job.v1';
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const settled = new Set(['done', 'failed', 'unknown']);
const missingRecord = Symbol('missing job record');

function resolveStateDir(explicit) {
  return explicit || process.env.KAZE_COUNCIL_STATE_DIR || join(homedir(), '.cache', 'kaze-web-council');
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

function fingerprintOf({ prompt, providers, depth, allowMuse }) {
  return digest(JSON.stringify({ prompt, providers: [...providers].sort(), depth, allowMuse }));
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function readOwner(lockDir) {
  try {
    return JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function readRecord(path) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return missingRecord;
    return { state: 'unreadable', reason: `The stored job record could not be read (${error.code || error.message}).` };
  }
  try {
    const record = JSON.parse(raw);
    return record && typeof record === 'object' && !Array.isArray(record)
      ? record
      : { state: 'unreadable', reason: 'The stored job record does not contain a job object.' };
  } catch {
    return { state: 'unreadable', reason: 'The stored job record is not valid JSON.' };
  }
}

async function writeRecord(path, value) {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(temporary, path);
}

async function waitForRecord(path, waitMs, pollMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const record = await readRecord(path);
    if (record !== missingRecord && settled.has(record.state)) return record;
    if (Date.now() >= deadline) return null;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

async function withReapLock(lockDir, fn) {
  const reapDir = `${lockDir}.reap`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await mkdir(reapDir);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const current = await stat(reapDir).catch(() => null);
    if (!current) continue;
    if (Date.now() - current.mtimeMs > 30_000) {
      await rm(reapDir, { recursive: true, force: true }).catch(() => null);
      continue;
    }
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
  try {
    await fn();
    return true;
  } finally {
    await rm(reapDir, { recursive: true, force: true }).catch(() => null);
  }
}

async function acquireLock(lockDir, { waitMs, staleMs, pollMs, token }) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(lockDir);
      await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
        pid: process.pid, token, host: hostname(), at: new Date().toISOString(),
      }), { mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const owner = await readOwner(lockDir);
    const current = await stat(lockDir).catch(() => null);
    if (!current) continue;
    const stale = Date.now() - current.mtimeMs > staleMs;
    if (owner ? !processAlive(owner.pid) : stale) {
      await withReapLock(lockDir, async () => {
        const latestOwner = await readOwner(lockDir);
        const latest = await stat(lockDir).catch(() => null);
        if (!latest) return;
        const stillStale = latestOwner
          ? !processAlive(latestOwner.pid)
          : Date.now() - latest.mtimeMs > staleMs;
        if (stillStale) await rm(lockDir, { recursive: true, force: true }).catch(() => null);
      });
      continue;
    }
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

async function releaseLock(lockDir, token) {
  const owner = await readOwner(lockDir);
  if (owner?.token !== token) return;
  await rm(join(lockDir, 'owner.json'), { force: true }).catch(() => null);
  await rm(lockDir, { recursive: true, force: true }).catch(() => null);
}

function problemWith(record, fingerprint, base) {
  if (record.state === 'unreadable') return { ...base, state: 'unknown', reason: record.reason };
  if (record.schema !== schema) {
    return { ...base, state: 'unknown', reason: 'The stored job record has an unknown schema and was not reused.' };
  }
  if (record.fingerprint !== fingerprint) {
    return record.fingerprint
      ? { ...base, state: 'conflict', reason: 'This job id was already used with different request parameters.' }
      : { ...base, state: 'unknown', reason: 'The stored job record has no request fingerprint and was not reused.' };
  }
  const states = new Set(['started', ...settled]);
  if (!states.has(record.state)) {
    return { ...base, state: 'unknown', reason: 'The stored job record has an unrecognized state and was not reused.' };
  }
  return settled.has(record.state) ? record : null;
}

/**
 * Run one council review under a machine-wide lock, keyed by a stable job id
 * (normally the Raft message id). A settled job with the same request returns
 * its stored result instead of running again; the same id with different
 * parameters is a conflict. A job that started but never finished is reported
 * as `unknown` and never retried automatically, because its submission state
 * is not knowable.
 */
export async function runJob(browser, job, deps = {}) {
  const { ask = askCouncil, pollMs = 500 } = deps;
  if (!job || typeof job !== 'object') throw new Error('Provide a job object.');
  if (typeof job.id !== 'string' || !idPattern.test(job.id)) throw new Error('Invalid job id.');
  const prompt = typeof job.prompt === 'string' ? job.prompt.trim() : '';
  if (!prompt) throw new Error('Provide a nonempty prompt.');
  if (!Array.isArray(job.providers) || !job.providers.length || !job.providers.every(id => typeof id === 'string')) {
    throw new Error('Select at least one provider.');
  }

  const providers = [...new Set(job.providers)];
  const depth = job.depth ?? 'quick';
  const allowMuse = job.allowMuse ?? false;
  const timeoutMs = job.timeoutMs ?? 90_000;
  const waitMs = job.waitMs ?? 300_000;
  const staleMs = job.staleMs ?? 600_000;
  const stateDir = resolveStateDir(job.stateDir);
  const jobsDir = join(stateDir, 'jobs');
  const lockDir = join(stateDir, 'locks', 'run.lock');
  const recordPath = join(jobsDir, `${job.id}.json`);
  await mkdir(jobsDir, { recursive: true });
  await mkdir(join(stateDir, 'locks'), { recursive: true });

  const base = {
    schema, id: job.id, prompt, promptSha256: digest(prompt),
    fingerprint: fingerprintOf({ prompt, providers, depth, allowMuse }),
    providers, depth, allowMuse,
  };

  const existing = await readRecord(recordPath);
  if (existing !== missingRecord) {
    const problem = problemWith(existing, base.fingerprint, base);
    if (problem) return problem;
    if (existing.state === 'started') {
      const started = Date.parse(existing.startedAt);
      if (!Number.isFinite(started) || Date.now() - started > staleMs) {
        const unknown = {
          ...base, state: 'unknown', finishedAt: new Date().toISOString(),
          reason: 'An earlier run started but never finished; it was not retried automatically.',
        };
        await writeRecord(recordPath, unknown);
        return unknown;
      }
      const settledRecord = await waitForRecord(recordPath, waitMs, pollMs);
      if (settledRecord) return settledRecord;
      return { ...base, state: 'busy', reason: 'Another run of this job is still in progress.' };
    }
  }

  const token = randomUUID();
  const locked = await acquireLock(lockDir, { waitMs, staleMs, pollMs, token });
  if (!locked) return { ...base, state: 'busy', reason: 'Another council job is still running on this machine.' };

  const heartbeat = setInterval(() => {
    utimes(lockDir, new Date(), new Date()).catch(() => null);
  }, Math.max(1_000, Math.min(30_000, Math.floor(staleMs / 6))));
  heartbeat.unref?.();

  try {
    const again = await readRecord(recordPath);
    if (again !== missingRecord) {
      const problem = problemWith(again, base.fingerprint, base);
      if (problem) return problem;
      if (again.state === 'started') {
        return await waitForRecord(recordPath, waitMs, pollMs)
          ?? { ...base, state: 'busy', reason: 'Another run of this job is still in progress.' };
      }
    }

    const record = { ...base, state: 'started', startedAt: new Date().toISOString() };
    await writeRecord(recordPath, record);

    let rows;
    try {
      rows = await ask(browser, { providers, prompt, depth, allowMuse, timeoutMs });
    } catch (error) {
      const failed = {
        ...record, state: 'failed', finishedAt: new Date().toISOString(),
        reason: error?.message || String(error),
      };
      await writeRecord(recordPath, failed);
      return failed;
    }

    const finished = { ...record, state: 'done', finishedAt: new Date().toISOString(), rows };
    await writeRecord(recordPath, finished);
    return finished;
  } finally {
    clearInterval(heartbeat);
    await releaseLock(lockDir, token);
  }
}
