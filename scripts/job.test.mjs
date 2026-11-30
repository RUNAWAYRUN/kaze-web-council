import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { runJob } from './job.mjs';

const schema = 'kaze-web-council.job.v1';

function fingerprintOf({ prompt, providers, depth = 'quick', allowMuse = false }) {
  const digest = text => createHash('sha256').update(text).digest('hex');
  return digest(JSON.stringify({ prompt, providers: [...providers].sort(), depth, allowMuse }));
}

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'council-job-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function reply(provider, prompt) {
  return [{ provider, status: 'confirmed', answer: prompt, mode: 'quick', elapsedMs: 1 }];
}

test('the same job id runs once and returns the stored result', async t => {
  const stateDir = await workspace(t);
  let calls = 0;
  const ask = async (_browser, { prompt }) => {
    calls += 1;
    await sleep(20);
    return reply('gemini', prompt);
  };
  const job = { id: 'dup-1', prompt: 'same question', providers: ['gemini'], stateDir, waitMs: 2_000 };

  const first = await runJob({}, job, { ask, pollMs: 10 });
  const second = await runJob({}, job, { ask, pollMs: 10 });

  assert.equal(calls, 1);
  assert.equal(first.state, 'done');
  assert.deepEqual(second, first);
  const mode = (await stat(join(stateDir, 'jobs', 'dup-1.json'))).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('different jobs are serialized across concurrent callers', async t => {
  const stateDir = await workspace(t);
  const events = [];
  let active = 0;
  const ask = async (_browser, { prompt }) => {
    active += 1;
    assert.equal(active, 1, 'two council runs overlapped');
    events.push(`start:${prompt}`);
    await sleep(80);
    events.push(`end:${prompt}`);
    active -= 1;
    return reply('gemini', prompt);
  };
  const first = runJob({}, { id: 'order-1', prompt: 'first', providers: ['gemini'], stateDir, waitMs: 5_000 }, { ask, pollMs: 10 });
  await sleep(15);
  const second = runJob({}, { id: 'order-2', prompt: 'second', providers: ['gemini'], stateDir, waitMs: 5_000 }, { ask, pollMs: 10 });

  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.state, 'done');
  assert.equal(two.state, 'done');
  assert.deepEqual(events, ['start:first', 'end:first', 'start:second', 'end:second']);
});

test('a started job that never finished is reported unknown, not retried', async t => {
  const stateDir = await workspace(t);
  await mkdir(join(stateDir, 'jobs'), { recursive: true });
  await writeFile(join(stateDir, 'jobs', 'stale-1.json'), JSON.stringify({
    schema, id: 'stale-1', state: 'started', startedAt: new Date(Date.now() - 3_600_000).toISOString(),
    prompt: 'was it sent?', promptSha256: 'irrelevant',
    fingerprint: fingerprintOf({ prompt: 'was it sent?', providers: ['gemini'] }),
  }));
  let calls = 0;
  const ask = async () => { calls += 1; return reply('gemini', 'x'); };

  const result = await runJob({}, {
    id: 'stale-1', prompt: 'was it sent?', providers: ['gemini'], stateDir, waitMs: 1_000,
  }, { ask, pollMs: 10 });

  assert.equal(calls, 0);
  assert.equal(result.state, 'unknown');
  assert.match(result.reason, /not retried/);
});

test('a failed run is remembered instead of being run again', async t => {
  const stateDir = await workspace(t);
  let calls = 0;
  const ask = async () => { calls += 1; throw new Error('driver exploded'); };
  const job = { id: 'fail-1', prompt: 'q', providers: ['gemini'], stateDir, waitMs: 1_000 };

  const first = await runJob({}, job, { ask, pollMs: 10 });
  const second = await runJob({}, job, { ask, pollMs: 10 });

  assert.equal(calls, 1);
  assert.equal(first.state, 'failed');
  assert.match(first.reason, /driver exploded/);
  assert.deepEqual(second, first);
});

test('a stale lock is taken over', async t => {
  const stateDir = await workspace(t);
  const lockDir = join(stateDir, 'locks', 'run.lock');
  await mkdir(lockDir, { recursive: true });
  const old = new Date(Date.now() - 3_600_000);
  await utimes(lockDir, old, old);

  const result = await runJob({}, {
    id: 'lock-1', prompt: 'q', providers: ['gemini'], stateDir, waitMs: 2_000,
  }, { ask: async (_b, { prompt }) => reply('gemini', prompt), pollMs: 10 });

  assert.equal(result.state, 'done');
});

test('a corrupt stored record is reported unknown, not run again', async t => {
  const stateDir = await workspace(t);
  await mkdir(join(stateDir, 'jobs'), { recursive: true });
  await writeFile(join(stateDir, 'jobs', 'corrupt-1.json'), '{not json');
  let calls = 0;
  const ask = async () => { calls += 1; return reply('gemini', 'x'); };

  const result = await runJob({}, {
    id: 'corrupt-1', prompt: 'q', providers: ['gemini'], stateDir, waitMs: 1_000,
  }, { ask, pollMs: 10 });

  assert.equal(calls, 0);
  assert.equal(result.state, 'unknown');
  assert.match(result.reason, /not valid JSON/);
});

test('the same id with different parameters is a conflict, not a cached answer', async t => {
  const stateDir = await workspace(t);
  let calls = 0;
  const ask = async (_browser, { prompt }) => { calls += 1; return reply('gemini', prompt); };
  const first = await runJob({}, {
    id: 'same-1', prompt: 'first question', providers: ['gemini'], stateDir, waitMs: 1_000,
  }, { ask, pollMs: 10 });
  const second = await runJob({}, {
    id: 'same-1', prompt: 'different question', providers: ['gemini'], stateDir, waitMs: 1_000,
  }, { ask, pollMs: 10 });

  assert.equal(first.state, 'done');
  assert.equal(second.state, 'conflict');
  assert.equal(calls, 1);
});

test('a live owner keeps its lock past the stale threshold', async t => {
  const stateDir = await workspace(t);
  const lockDir = join(stateDir, 'locks', 'run.lock');
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live-owner' }));
  const old = new Date(Date.now() - 3_600_000);
  await utimes(lockDir, old, old);
  let calls = 0;
  const ask = async () => { calls += 1; return reply('gemini', 'x'); };

  const result = await runJob({}, {
    id: 'live-1', prompt: 'q', providers: ['gemini'], stateDir, waitMs: 200,
  }, { ask, pollMs: 20 });

  assert.equal(calls, 0);
  assert.equal(result.state, 'busy');
  assert.equal((await stat(lockDir)).isDirectory(), true, 'the live owner lock was deleted');
});

test('two reclaimers of a stale lock do not both run', async t => {
  const stateDir = await workspace(t);
  const lockDir = join(stateDir, 'locks', 'run.lock');
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: 999_999, token: 'dead' }));
  const old = new Date(Date.now() - 3_600_000);
  await utimes(lockDir, old, old);
  let active = 0;
  let maxActive = 0;
  const ask = async (_browser, { prompt }) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(60);
    active -= 1;
    return reply('gemini', prompt);
  };
  const job = id => ({ id, prompt: id, providers: ['gemini'], stateDir, waitMs: 5_000 });
  const results = await Promise.all([
    runJob({}, job('reap-1'), { ask, pollMs: 10 }),
    runJob({}, job('reap-2'), { ask, pollMs: 10 }),
  ]);

  assert.equal(maxActive, 1);
  assert.deepEqual(results.map(result => result.state), ['done', 'done']);
});

test('a record with an unrecognized state is not run again', async t => {
  const stateDir = await workspace(t);
  let calls = 0;
  const ask = async (_browser, { prompt }) => { calls += 1; return reply('gemini', prompt); };
  const job = { id: 'weird-1', prompt: 'q', providers: ['gemini'], stateDir, waitMs: 1_000 };
  const first = await runJob({}, job, { ask, pollMs: 10 });
  assert.equal(first.state, 'done');

  const recordPath = join(stateDir, 'jobs', 'weird-1.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  record.state = 'paused';
  await writeFile(recordPath, JSON.stringify(record));

  const second = await runJob({}, job, { ask, pollMs: 10 });
  assert.equal(second.state, 'unknown');
  assert.equal(calls, 1);
});

test('an unsafe job id is refused before anything is written', async t => {
  const stateDir = await workspace(t);
  await assert.rejects(
    runJob({}, { id: '../escape', prompt: 'q', providers: ['gemini'], stateDir }),
    /Invalid job id/,
  );
});

test('JSON records that resemble a missing entry are not rerun', async t => {
  const stateDir = await workspace(t);
  const jobsDir = join(stateDir, 'jobs');
  await mkdir(jobsDir, { recursive: true });
  const job = { id: 'bad-record', prompt: 'q', providers: ['gemini'], stateDir };
  const ask = () => { throw new Error('the existing record must prevent execution'); };
  for (const stored of ['null', '{"state":"missing"}']) {
    await writeFile(join(jobsDir, 'bad-record.json'), stored);
    assert.equal((await runJob({}, job, { ask })).state, 'unknown');
  }
});
