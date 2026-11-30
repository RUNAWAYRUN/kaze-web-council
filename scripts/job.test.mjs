import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { runJob } from './job.mjs';

const schema = 'kaze-web-council.job.v1';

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

test('an unsafe job id is refused before anything is written', async t => {
  const stateDir = await workspace(t);
  await assert.rejects(
    runJob({}, { id: '../escape', prompt: 'q', providers: ['gemini'], stateDir }),
    /Invalid job id/,
  );
});
