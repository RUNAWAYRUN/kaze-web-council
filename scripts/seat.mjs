import { execFile, spawn } from 'node:child_process';
import { appendFile, mkdir, readFile, readdir, rename, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const jobScript = fileURLToPath(new URL('./job.mjs', import.meta.url));
const messageId = /^[\da-f]{8}(?:-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?$/i;

export function extractRequest(body, handle) {
  const text = body.trimStart();
  const prefix = `@${handle}`;
  if (text.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
  const rest = text.slice(prefix.length);
  if (rest && !/^[\s:：]/u.test(rest)) return null;
  return rest.trimStart().replace(/^[:：]/u, '').trim();
}

export function routeAllowed(target, channels) {
  const [channel, thread, extra] = target.split(':');
  return channels.includes(channel) && extra === undefined && (thread === undefined || /^[\da-f]{8}$/i.test(thread));
}

export function parseMessages(page) {
  const messages = [];
  let current;
  for (const line of page.split('\n')) {
    const header = line.match(/^\[target=(\S+) msg=(\S+) time=(.+?) type=(\w+)[^\]]*\] @([^:]+): ?(.*)$/u);
    if (header) {
      const [, target, id, time, type, sender, body] = header;
      current = { target, id, time, type, sender: sender.split(' ')[0], body };
      messages.push(current);
    } else {
      const continuation = line.match(/^\s*│ ?(.*)$/u);
      if (current && continuation) current.body += `\n${continuation[1]}`;
      else current = undefined;
    }
  }
  return messages;
}

function config() {
  const env = process.env;
  const { COUNCIL_RAFT_BIN: raft, COUNCIL_RAFT_PROFILE: profile, COUNCIL_AGENT_ID: agentId } = env;
  const channels = (env.COUNCIL_CHANNELS ?? '').split(',').map(channel => channel.trim()).filter(Boolean);
  if (!raft || !isAbsolute(raft) || !profile || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(agentId ?? '') || !channels.length || channels.some(channel => !/^#[^:\s]+$/u.test(channel))) {
    throw new Error('Set COUNCIL_RAFT_BIN (absolute standalone CLI path), COUNCIL_RAFT_PROFILE, COUNCIL_AGENT_ID and COUNCIL_CHANNELS.');
  }
  const kaze = env.COUNCIL_KAZE_MCP ?? join(homedir(), 'Library', 'Application Support', 'Kite', 'bin', 'kaze-mcp');
  const state = resolve(env.COUNCIL_SEAT_STATE_DIR ?? join(homedir(), '.local', 'state', 'kaze-web-council', agentId));
  return { raft, profile, agentId, channels, kaze, state };
}

function runRaft(settings, args, input = '') {
  return new Promise((fulfill, reject) => {
    const child = execFile(settings.raft, ['--profile', settings.profile, ...args], {
      timeout: 45_000, maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (args[1] === 'send' && /\bSEND_HELD_AS_DRAFT\b/u.test(`${stdout}\n${stderr}`)) reject(new Error('SEND_HELD_AS_DRAFT'));
      else if (error) reject(new Error(`Raft ${args.slice(0, 2).join(' ')} failed.`));
      else fulfill(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function kazeJavaScript(command, code, timeoutMs) {
  return new Promise((fulfill, reject) => {
    const child = spawn(command, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => settle(new Error('Kaze timed out.')), timeoutMs + 5_000);
    function settle(error, result) {
      clearTimeout(timer);
      lines.close();
      child.kill();
      if (error) reject(error);
      else fulfill(result);
    }
    function send(method, params, id) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params, id })}\n`);
    }
    child.on('error', () => settle(new Error('Cannot start the configured Kaze MCP launcher.')));
    child.on('close', () => settle(new Error('Kaze MCP closed before returning a result.')));
    child.stdin.on('error', () => settle(new Error('Kaze MCP stopped accepting input.')));
    lines.on('line', line => {
      let envelope;
      try { envelope = JSON.parse(line); } catch { return; }
      try {
        if (envelope.id === 1) {
          if (!envelope.result) throw new Error();
          send('notifications/initialized');
          send('tools/call', { name: 'js', arguments: { code, timeoutMs } }, 2);
        } else if (envelope.id === 2) {
          const text = envelope.result?.content?.find(part => part.type === 'text')?.text;
          const value = JSON.parse(text);
          if (envelope.result?.isError || !value.ok) throw new Error();
          settle(null, JSON.parse(value.value));
        }
      } catch {
        settle(new Error('Kaze did not return a confirmed tool result.'));
      }
    });
    send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'council-seat', version: '1' } }, 1);
  });
}

function formatResult(id, result) {
  const heading = `**Web Council · ${id.slice(0, 8)}**`;
  if (result.state !== 'done') return `${heading}\n\nStatus: ${result.state}. ${result.reason ?? ''}`.trimEnd();
  const sections = result.rows.map(row => {
    const seconds = Number.isFinite(row.elapsedMs) ? `${(row.elapsedMs / 1_000).toFixed(1)}s` : 'unknown time';
    const mode = typeof row.mode === 'object' && row.mode ? Object.values(row.mode).join(', ') : (row.mode ?? 'default');
    const answer = String(row.answer ?? row.reason ?? 'No result.');
    const characters = [...answer];
    const preview = characters.length > 2_500 ? `${characters.slice(0, 2_500).join('')}\n[Excerpt truncated]` : answer;
    const fence = '~'.repeat(Math.max(3, ...Array.from(preview.matchAll(/~+/gu), match => match[0].length + 1)));
    return `**${row.provider} · ${row.status} · ${mode} · ${seconds}**\n\n${fence}\n${preview}\n${fence}`;
  });
  return [heading, ...sections].join('\n\n');
}

async function put(path, record) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
  await rename(temporary, path);
}

async function audit(settings, entry) {
  try {
    await appendFile(join(settings.state, 'audit.log'), `${new Date().toISOString()} ${entry}\n`, { mode: 0o600 });
  } catch {
    console.error('Cannot append to the audit log.');
  }
}

async function cycle(settings, handle) {
  const inbox = await runRaft(settings, ['inbox', 'check']);
  const targets = new Set(Array.from(inbox.matchAll(/read: raft inbox read --target "([^"]+)"/gu), match => match[1]));
  for (const target of targets) {
    if (!routeAllowed(target, settings.channels)) continue;
    const page = await runRaft(settings, ['inbox', 'read', '--target', target]);
    for (const message of parseMessages(page)) {
      if (message.target !== target || !messageId.test(message.id) || !['human', 'agent'].includes(message.type)) continue;
      if (message.sender.toLowerCase() === handle.toLowerCase()) continue;
      const prompt = extractRequest(message.body, handle);
      if (!prompt) continue;
      try {
        await writeFile(join(settings.state, `${message.id}.json`), JSON.stringify({ id: message.id, target, prompt, time: message.time, state: 'queued' }), { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }

  const pending = [];
  for (const name of await readdir(settings.state)) {
    const id = name.replace(/\.json$/u, '');
    if (name === id || !messageId.test(id)) continue;
    const path = join(settings.state, name);
    let record;
    try { record = JSON.parse(await readFile(path, 'utf8')); } catch {
      console.error(`Cannot read the local record for ${id}.`);
      continue;
    }
    if (record?.id !== id || typeof record.target !== 'string' || !routeAllowed(record.target, settings.channels)) continue;
    if (['queued', 'ready'].includes(record.state)) pending.push({ path, record });
  }
  pending.sort((left, right) => String(left.record.time).localeCompare(String(right.record.time)));
  for (const { path, record } of pending) {
    const { id } = record;
    if (record.state === 'queued') {
      const job = { id, prompt: record.prompt, providers: ['gemini', 'muse'], depth: 'quick', allowMuse: true, timeoutMs: 90_000, waitMs: 2_000 };
      let result;
      try {
        result = await kazeJavaScript(settings.kaze, `const { runJob } = await import(${JSON.stringify(jobScript)});\nconst result = await runJob(browser, ${JSON.stringify(job)});\nJSON.stringify(result);`, 135_000);
      } catch {
        result = { state: 'unknown', reason: 'Kaze did not confirm the result. Check the existing site tabs before submitting again.' };
      }
      if (result.state === 'busy') return;
      record.reply = formatResult(id, result);
      record.state = 'ready';
      delete record.prompt;
      await put(path, record);
      const sites = (result.rows ?? []).map(row => `${row.provider}:${row.status}`).join(',') || '-';
      await audit(settings, `review ${id} ${record.target} ${result.state} ${sites}`);
    }
    if (record.state !== 'ready') continue;
    record.state = 'sending';
    await put(path, record);
    try {
      await runRaft(settings, ['message', 'send', '--target', record.target], record.reply);
      await put(path, { id, target: record.target, state: 'done' });
      await audit(settings, `delivered ${id} ${record.target}`);
    } catch (error) {
      if (error.message === 'SEND_HELD_AS_DRAFT') {
        await put(path, { ...record, state: 'ready' });
        await audit(settings, `held ${id} ${record.target}`);
      } else {
        console.error(`Review ${id} before resending its Raft reply. Delivery is unconfirmed.`);
        await audit(settings, `unconfirmed ${id} ${record.target}`);
      }
    }
  }
}

async function main() {
  const settings = config();
  const identity = JSON.parse(await runRaft(settings, ['auth', 'whoami'])).data;
  if (!identity?.serverConfirmed || identity.agent?.external !== true || identity.agent.id !== settings.agentId) {
    throw new Error('The standalone Raft profile must resolve to the configured external agent.');
  }
  if (process.argv.includes('--check')) {
    const probe = `const { runJob } = await import(${JSON.stringify(jobScript)});\nJSON.stringify(typeof runJob === 'function' && typeof browser.tabs.new === 'function');`;
    if (await kazeJavaScript(settings.kaze, probe, 10_000) !== true) throw new Error('The Kaze worker cannot load runJob.');
    console.log(`Raft identity ${identity.agent.name} and Kaze runner verified.`);
    return;
  }
  await mkdir(settings.state, { recursive: true, mode: 0o700 });
  const lock = join(settings.state, 'listener.lock');
  await mkdir(lock, { mode: 0o700 }).catch(() => { throw new Error('Cannot acquire listener.lock in the configured state directory.'); });
  console.log(`Listening as ${identity.agent.name} on ${settings.channels.length} configured channels.`);
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { stopping = true; });
  try {
    while (!stopping) {
      try {
        await cycle(settings, identity.agent.name);
      } catch (error) {
        console.error(error.message);
        if (process.argv.includes('--once')) throw error;
      }
      if (process.argv.includes('--once') || stopping) return;
      await sleep(5_000);
    }
  } finally {
    await rmdir(lock);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
