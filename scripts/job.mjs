import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { askCouncil } from './council.mjs';

const schema = 'kaze-web-council.job.v1';
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const settled = new Set(['done', 'failed', 'unknown']);

function resolveStateDir(explicit) {
  return explicit || process.env.KAZE_COUNCIL_STATE_DIR || join(homedir(), '.cache', 'kaze-web-council');
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

async function readRecord(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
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
    if (record && settled.has(record.state)) return record;
    if (Date.now() >= deadline) return null;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

async function acquireLock(lockDir, { waitMs, staleMs, pollMs }) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(lockDir);
      await writeFile(join(lockDir, 'owner'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const current = await stat(lockDir).catch(() => null);
    if (!current) continue;
    if (Date.now() - current.mtimeMs > staleMs) {
      await rm(lockDir, { recursive: true, force: true }).catch(() => null);
      continue;
    }
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

/**
 * Run one council review under a machine-wide lock, keyed by a stable job id
 * (normally the Raft message id). A settled job is returned from disk instead
 * of running again; a job whose earlier run started but never finished is
 * reported as `unknown` and never retried automatically, because its
 * submission state is not knowable.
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

  const base = { schema, id: job.id, prompt, promptSha256: digest(prompt), providers, depth, allowMuse };

  const existing = await readRecord(recordPath);
  if (existing && settled.has(existing.state)) return existing;
  if (existing?.state === 'started') {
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

  const locked = await acquireLock(lockDir, { waitMs, staleMs, pollMs });
  if (!locked) return { ...base, state: 'busy', reason: 'Another council job is still running on this machine.' };

  try {
    const again = await readRecord(recordPath);
    if (again && settled.has(again.state)) return again;
    if (again?.state === 'started') {
      return await waitForRecord(recordPath, waitMs, pollMs)
        ?? { ...base, state: 'busy', reason: 'Another run of this job is still in progress.' };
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
    await rm(lockDir, { recursive: true, force: true }).catch(() => null);
  }
}
