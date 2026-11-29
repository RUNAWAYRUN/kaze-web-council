import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { configureMode } from './modes.mjs';

const defaultTimeout = 90_000;
const pollInterval = 400;
const stableWindow = 1_600;
const sessions = new WeakMap();

function getSession(browser) {
  let session = sessions.get(browser);
  if (!session) {
    session = { active: new Set(), submitted: Promise.resolve() };
    sessions.set(browser, session);
  }
  return session;
}

async function loadProvider(id) {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('Invalid provider ID.');
  const path = new URL(`../providers/${id}.yaml`, import.meta.url);
  const provider = JSON.parse(await readFile(path, 'utf8'));
  const entry = new URL(provider.entry);
  const selectors = ['composer', 'send', 'answer', 'stop', 'login'];
  if (provider.id !== id || entry.protocol !== 'https:' || !entry.href.startsWith(`${entry.origin}/`) ||
      typeof provider.isolated !== 'boolean' || !selectors.every(key => typeof provider[key] === 'string' && provider[key]) ||
      !['fill', 'cdp'].includes(provider.input) || !['input', 'dom'].includes(provider.click) ||
      (!provider.isolated && !provider.consent)) {
    throw new Error('Invalid provider configuration.');
  }
  return provider;
}

function inspectPage({ provider, turn }) {
  const visible = element => Boolean(element.getClientRects().length && getComputedStyle(element).visibility === 'visible');
  const find = selector => [...document.querySelectorAll(selector)].filter(visible);
  const composers = find(provider.composer);
  const composer = composers.length === 1 ? composers[0] : null;
  let answers = find(provider.answer).filter(element => !element.parentElement?.closest(provider.answer));
  const messages = provider.turn ? [...document.querySelectorAll(provider.turn.item)] : [];
  const userMessages = provider.turn ? messages.filter(element => element.matches(provider.turn.user)) : [];
  if (turn && provider.turn) {
    const normalized = text => text.replace(/\s+/g, ' ').trim();
    const expected = normalized(turn.prompt);
    const sent = userMessages.findLast(element => {
      const id = element.getAttribute(provider.turn.id);
      return id && !turn.userIds.includes(id) && [element, ...element.querySelectorAll('p')]
        .some(part => normalized(part.innerText) === expected);
    });
    const position = messages.indexOf(sent);
    const nextUser = messages.findIndex((element, index) => index > position && element.matches(provider.turn.user));
    const replyMessages = new Set(position < 0 ? [] : messages.slice(position + 1, nextUser < 0 ? messages.length : nextUser));
    answers = answers.filter(element => replyMessages.has(element.closest(provider.turn.item)));
  }
  const sendButtons = find(provider.send);
  const loginLabel = provider.loginLabels?.length && find('button,a').some(element =>
    provider.loginLabels.includes(element.innerText.trim()));
  return {
    writable: Boolean(composer && !composer.disabled && !composer.readOnly &&
      composer.getAttribute('aria-disabled') !== 'true' && (composer.isContentEditable || 'value' in composer)),
    draft: (composer?.value ?? composer?.innerText ?? '').trim(),
    login: find(provider.login).length > 0 || Boolean(loginLabel),
    stop: find(provider.stop).length > 0,
    sendReady: sendButtons.length === 1 && !sendButtons[0].disabled && sendButtons[0].getAttribute('aria-disabled') !== 'true',
    count: answers.length,
    tail: answers.at(-1)?.innerText.trim() ?? '',
    completed: Boolean(provider.complete && answers.at(-1)?.closest(provider.complete)),
    userIds: provider.turn ? userMessages.map(element => element.getAttribute(provider.turn.id)).filter(Boolean) : [],
  };
}

function clickUniqueSend({ selector, entry }) {
  if (entry && `${location.origin}${location.pathname}` !== entry) return false;
  const buttons = [...document.querySelectorAll(selector)].filter(button =>
    button.getClientRects().length && getComputedStyle(button).visibility === 'visible');
  if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute('aria-disabled') === 'true') {
    return false;
  }
  buttons[0].click();
  return true;
}

function clearTextarea(selector) {
  const inputs = [...document.querySelectorAll(selector)].filter(input => input.getClientRects().length);
  if (inputs.length !== 1 || !(inputs[0] instanceof HTMLTextAreaElement)) return false;
  const input = inputs[0];
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return input.value === '';
}

export function observeTurn(anchor, state, sample, now) {
  const stopSeen = state.stopSeen || sample.stop;
  const text = sample.count > anchor.count ? sample.tail : '';
  const unchangedSince = text === state.text && !sample.stop ? state.unchangedSince : now;
  const confirmed = Boolean(text && (stopSeen || sample.completed) && !sample.stop && now - unchangedSince >= stableWindow);
  return { text, stopSeen, unchangedSince, confirmed };
}

async function readState(tab, provider, turn = null) {
  return tab.evaluate(inspectPage, { arg: { provider, turn }, timeoutMs: 4_000 });
}

async function verifyOrigin(tab, provider) {
  if (new URL(await tab.url()).origin !== new URL(provider.entry).origin) {
    throw new Error('The site redirected to a different origin. Check sign-in.');
  }
}

async function verifyEntry(tab, provider) {
  const current = new URL(await tab.url());
  const entry = new URL(provider.entry);
  if (current.origin !== entry.origin) throw new Error('The site redirected to a different origin. Check sign-in.');
  if (provider.requireEntryPath && current.pathname !== entry.pathname) {
    throw new Error('The new conversation page is unavailable. Nothing was submitted.');
  }
}

async function sendPrompt(tab, provider, prompt) {
  await verifyEntry(tab, provider);
  const anchor = await readState(tab, provider);
  if (anchor.login) throw new Error('Complete sign-in in the Kaze browser.');
  if (!anchor.writable) throw new Error('The expected composer is unavailable. Check sign-in and the page layout.');
  if (anchor.stop) throw new Error('The site is already generating a reply.');
  const composer = { selector: provider.composer };
  if (provider.input === 'cdp') {
    if (anchor.draft && !(await tab.evaluate(clearTextarea, { arg: provider.composer, timeoutMs: 4_000 }))) {
      throw new Error('Unable to replace the restored draft.');
    }
    await tab.act({ action: 'focus', target: composer, timeoutMs: 4_000 });
    await tab.cdp.send('Input.insertText', { text: prompt });
  } else {
    await tab.act({ action: 'fill', target: composer, value: prompt, timeoutMs: 4_000 });
  }
  const prepared = await readState(tab, provider);
  await verifyEntry(tab, provider);
  const answersChanged = !provider.turn && (prepared.count !== anchor.count || prepared.tail !== anchor.tail);
  if (prepared.draft !== prompt || !prepared.sendReady || prepared.stop || answersChanged) {
    throw new Error('The draft or conversation changed before submission.');
  }
  return provider.turn ? prepared : anchor;
}

async function waitForReply(tab, provider, anchor, prompt, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const selection = provider.turn ? { prompt, userIds: anchor.userIds } : null;
  const answerAnchor = selection ? { count: 0 } : anchor;
  let turn = { stopSeen: false, text: '', unchangedSince: Date.now() };
  while (Date.now() < deadline) {
    await verifyOrigin(tab, provider);
    const sample = await readState(tab, provider, selection);
    turn = observeTurn(answerAnchor, turn, sample, Date.now());
    if (turn.confirmed) return { status: 'confirmed', answer: turn.text };
    await sleep(Math.min(pollInterval, Math.max(0, deadline - Date.now())));
  }
  return turn.text
    ? { status: 'unconfirmed', reason: 'A new reply appeared without a confirmed completion signal.' }
    : { status: 'failed', reason: 'Timed out waiting for a new reply.' };
}

async function askProvider(browser, provider, prompt, depth, timeoutMs, submitSequentially) {
  const start = Date.now();
  let tab;
  let sendStarted = false;
  let mode;
  try {
    tab = await browser.tabs.new(provider.entry);
    const composer = { selector: provider.composer };
    await tab.expect({ target: composer, visible: true }, { timeoutMs: 12_000 }).catch(() => null);
    const anchor = await submitSequentially(async () => {
      await verifyOrigin(tab, provider);
      if (depth !== 'current') mode = await configureMode(tab, provider, depth);
      const prepared = await sendPrompt(tab, provider, prompt);
      sendStarted = true;
      if (provider.click === 'dom') {
        const entry = provider.requireEntryPath ? new URL(provider.entry) : null;
        const clicked = await tab.evaluate(clickUniqueSend, {
          arg: { selector: provider.send, entry: entry && `${entry.origin}${entry.pathname}` }, timeoutMs: 4_000,
        });
        if (!clicked) {
          sendStarted = false;
          throw new Error('The send button was unavailable.');
        }
      } else {
        await tab.act({ action: 'click', target: { selector: provider.send }, timeoutMs: 4_000 });
      }
      return prepared;
    });
    const result = await waitForReply(tab, provider, anchor, prompt, timeoutMs);
    const conversation = new URL(await tab.url());
    return { provider: provider.id, ...result, mode, conversationUrl: `${conversation.origin}${conversation.pathname}`, elapsedMs: Date.now() - start };
  } catch (error) {
    return {
      provider: provider.id,
      status: sendStarted ? 'unconfirmed' : 'failed',
      mode,
      reason: sendStarted ? 'The site could not confirm the result after a send attempt.' : error.message,
      elapsedMs: Date.now() - start,
    };
  } finally {
    if (tab) await tab.close().catch(() => null);
  }
}

export async function askCouncil(browser, { providers, prompt, depth = 'current', allowMuse = false, timeoutMs = defaultTimeout }) {
  if (!Array.isArray(providers) || !providers.length || !providers.every(id => typeof id === 'string')) {
    throw new Error('Select at least one provider.');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Provide a nonempty prompt.');
  if (!['current', 'quick', 'standard', 'deep'].includes(depth)) throw new Error('Unknown thinking preset.');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 180_000) {
    throw new Error('timeoutMs must be an integer between 1000 and 180000.');
  }
  const session = getSession(browser);
  function submitSequentially(operation) {
    const pending = session.submitted.then(operation);
    session.submitted = pending.catch(() => null);
    return pending;
  }
  const rows = await Promise.all([...new Set(providers)].map(async id => {
    let provider;
    try {
      provider = await loadProvider(id);
    } catch {
      return { provider: id, status: 'failed', reason: 'Provider is missing or its configuration is invalid.' };
    }
    if (provider.consent && !allowMuse) {
      return { provider: id, status: 'failed', reason: provider.consent };
    }
    const origin = new URL(provider.entry).origin;
    if (session.active.has(origin)) {
      return { provider: id, status: 'failed', reason: 'This site already has an active council request in this browser session.' };
    }
    session.active.add(origin);
    try {
      return await askProvider(browser, provider, prompt.trim(), depth, timeoutMs, submitSequentially);
    } finally {
      session.active.delete(origin);
    }
  }));
  return rows;
}
