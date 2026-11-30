import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { extractRequest, parseMessages, routeAllowed } from './seat.mjs';

const exec = promisify(execFile);

test('only a leading exact handle turns a message into a request', () => {
  assert.equal(extractRequest('@WebConcil: First line\nsecond line', 'webconcil'), 'First line\nsecond line');
  assert.equal(extractRequest('For your information, @WebConcil is online.', 'WebConcil'), null);
  assert.equal(extractRequest('Quoted request\n@WebConcil see this', 'WebConcil'), null);
  assert.equal(extractRequest('@WebConcil2 text', 'WebConcil'), null);
});

test('the configured channel and its threads are allowed', () => {
  assert.equal(routeAllowed('#reviews:11223344', ['#reviews']), true);
  assert.equal(routeAllowed('#reviews', ['#reviews']), true);
  assert.equal(routeAllowed('#reviews:#12', ['#reviews']), false);
  assert.equal(routeAllowed('#reviews-old:11223344', ['#reviews']), false);
});

test('direct messages route only for configured peers', () => {
  assert.equal(routeAllowed('dm:@alice', ['#reviews'], ['@alice']), true);
  assert.equal(routeAllowed('dm:@alice:11223344', ['#reviews'], ['@alice']), true);
  assert.equal(routeAllowed('dm:@alice~human', ['#reviews'], ['@alice']), true);
  assert.equal(routeAllowed('dm:@alice~agent', ['#reviews'], ['@alice~agent']), true);
  assert.equal(routeAllowed('dm:@alice', ['#reviews']), false);
  assert.equal(routeAllowed('dm:@bob', ['#reviews'], ['@alice']), false);
  assert.equal(routeAllowed('dm:@alice:#12', ['#reviews'], ['@alice']), false);
  assert.equal(routeAllowed('dm:@alice', ['#alice'], ['@alice']), true);
  assert.equal(routeAllowed('#reviews', ['#reviews'], ['@alice']), true);
});

test('inbox parsing preserves a multiline request and its thread', () => {
  const [message] = parseMessages('[target=#reviews:11223344 msg=00445566 time=2026-11-30 03:15:13Z type=human] @tester: @Council Please review\n  │ next line');
  assert.equal(message.target, '#reviews:11223344');
  assert.equal(message.body, '@Council Please review\nnext line');
});

test('the relay forwards one request, limits the channel and waits for a held reply', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'council-seat-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const raft = join(directory, 'raft');
  const kaze = join(directory, 'kaze');
  const agentId = '10000000-0000-0000-0000-000000000000';
  const state = join(directory, 'state');
  const callLog = join(directory, 'calls');
  const replyLog = join(directory, 'replies');
  const target = '#reviews:11223344';
  const id = '00445566-1111-2222-3333-010101010101';
  const profiles = { PATH: process.env.PATH, COUNCIL_RAFT_BIN: raft, COUNCIL_RAFT_PROFILE: 'test', COUNCIL_AGENT_ID: agentId, COUNCIL_CHANNELS: '#reviews', COUNCIL_KAZE_MCP: kaze, COUNCIL_SEAT_STATE_DIR: state };
  await writeFile(raft, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(4);
const lines = value => process.stdout.write(value + '\\n');
if (args[0] === 'auth') lines(${JSON.stringify(JSON.stringify({ data: { serverConfirmed: true, agent: { external: true, id: agentId, name: 'Council' } } }))});
if (args[0] === 'inbox' && args[1] === 'check') lines('read: raft inbox read --target "${target}"\\nread: raft inbox read --target "#other"');
if (args[0] === 'inbox' && args[1] === 'read') {
  if (args[3] !== '${target}') process.exit(1);
  lines('[target=${target} msg=${id} time=2026-11-30 03:15:13Z type=human] @tester: @Council The approved question');
  lines('[target=${target} msg=00445567 time=2026-11-30 03:15:14Z type=human] @tester: This just mentions @Council in passing.');
}
if (args[0] === 'message' && args[1] === 'send') {
  if (args[3] !== '${target}') process.exit(1);
  const log = ${JSON.stringify(replyLog)};
  const existed = fs.existsSync(log);
  fs.appendFileSync(log, fs.readFileSync(0, 'utf8') + '\\n');
  if (!existed) { console.error('SEND_HELD_AS_DRAFT'); process.exit(1); }
  lines('Message sent to ${target}.');
}
`, { mode: 0o700 });
  await writeFile(kaze, `#!/usr/bin/env node
const fs = require('node:fs');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, params } = JSON.parse(line);
  if (id === undefined) return;
  if (id === 1) return console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
  fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(params.arguments.code) + '\\n');
  const job = { state: 'done', rows: [{ provider: 'gemini', status: 'confirmed', answer: 'Sample result' }] };
  const value = JSON.stringify({ ok: true, value: JSON.stringify(job) });
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: value }] } }));
});
`, { mode: 0o700 });
  const script = fileURLToPath(new URL('./seat.mjs', import.meta.url));
  for (const attempt of [1, 2, 3]) {
    await exec(process.execPath, [script, '--once'], { env: profiles, timeout: 5_000 });
    const record = JSON.parse(await readFile(join(state, `${id}.json`), 'utf8'));
    assert.equal(record.state, attempt === 1 ? 'ready' : 'done');
  }
  const calls = (await readFile(callLog, 'utf8')).trim().split('\n');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /The approved question/u);
  assert.doesNotMatch(calls[0], /passing/u);
  assert.equal((await readFile(replyLog, 'utf8')).match(/Sample result/gu).length, 2);
});
