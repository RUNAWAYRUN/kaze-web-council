import assert from 'node:assert/strict';
import { test } from 'node:test';
import { askCouncil, observeTurn } from './council.mjs';

const initial = { stopSeen: false, text: '', unchangedSince: 0 };

test('a history update with no new reply never becomes an answer', () => {
  const anchor = { count: 3 };
  let turn = observeTurn(anchor, initial, { count: 3, tail: 'older reply', stop: true }, 400);
  turn = observeTurn(anchor, turn, { count: 3, tail: 'edited older reply', stop: false }, 3000);
  assert.equal(turn.text, '');
  assert.equal(turn.confirmed, false);
});

test('stable text without observable generation stays unconfirmed', () => {
  const anchor = { count: 3 };
  const sample = { count: 4, tail: 'new reply', stop: false };
  const turn = observeTurn(anchor, initial, sample, 400);
  assert.equal(observeTurn(anchor, turn, sample, 3000).confirmed, false);
});

test('generation must end and a same-length edit resets the stability window', () => {
  const anchor = { count: 3 };
  let turn = observeTurn(anchor, initial, { count: 4, tail: 'row A', stop: true }, 400);
  turn = observeTurn(anchor, turn, { count: 4, tail: 'row B', stop: false }, 2400);
  assert.equal(turn.confirmed, false);
  turn = observeTurn(anchor, turn, { count: 4, tail: 'row B', stop: false }, 4000);
  assert.equal(turn.confirmed, true);
  assert.equal(turn.text, 'row B');
});

test('an explicit completion marker still needs a new, stable reply', () => {
  const anchor = { count: 3 };
  const old = observeTurn(anchor, initial, { count: 3, tail: 'old', completed: true, stop: false }, 400);
  assert.equal(old.confirmed, false);
  const sample = { count: 4, tail: 'new', completed: true, stop: false };
  const pending = observeTurn(anchor, old, sample, 800);
  assert.equal(pending.confirmed, false);
  assert.equal(observeTurn(anchor, pending, sample, 2400).confirmed, true);
});

test('unknown provider IDs cannot open tabs', async () => {
  const opened = [];
  const browser = { tabs: { new: async url => { opened.push(url); } } };
  const rows = await askCouncil(browser, { providers: ['../other'], prompt: 'test' });
  assert.deepEqual(opened, []);
  assert.equal(rows.length, 1);
  assert.match(rows[0].reason, /configuration/);
});

test('Muse opens a new side chat and does not send if redirected to the main chat', async () => {
  const opened = [];
  let pageReads = 0;
  let clicks = 0;
  let inserted = '';
  const browser = { tabs: { new: async url => {
    opened.push(url);
    return {
      url: async () => pageReads >= 2 ? 'https://muse.ai/' : url,
      expect: async () => {},
      act: async () => {},
      cdp: { send: async (_command, { text }) => { inserted = text; } },
      evaluate: async predicate => {
        if (predicate.name === 'clickUniqueSend') clicks += 1;
        pageReads += 1;
        return { writable: true, draft: inserted, sendReady: true, count: 0, tail: '' };
      },
      close: async () => {},
    };
  } } };
  const [row] = await askCouncil(browser, { providers: ['muse'], prompt: 'test' });
  assert.deepEqual(opened, ['https://muse.ai/thread/new']);
  assert.equal(inserted, 'test');
  assert.equal(clicks, 0);
  assert.equal(row.status, 'failed');
  assert.match(row.reason, /new conversation page is unavailable/);
});

test('overlapping calls to the same site are rejected until its active call settles', async () => {
  const opened = Promise.withResolvers();
  const release = Promise.withResolvers();
  let newTabs = 0;
  const browser = { tabs: { new: async () => {
    newTabs += 1;
    opened.resolve();
    await release.promise;
    throw new Error('Browser unavailable.');
  } } };
  const options = { providers: ['chatgpt'], prompt: 'test' };
  const pending = askCouncil(browser, options);
  await opened.promise;
  try {
    const [blocked] = await askCouncil(browser, options);
    assert.equal(blocked.status, 'failed');
    assert.match(blocked.reason, /already has an active council request/);
    assert.equal(newTabs, 1);
  } finally {
    release.resolve();
    await pending;
  }
  const [next] = await askCouncil(browser, options);
  assert.equal(next.reason, 'Browser unavailable.');
  assert.equal(newTabs, 2);
});

test('only the replacement text reaches the send button', async () => {
  let draft = 'restored draft';
  let sent;
  let closed = false;
  const browser = { tabs: { new: async (url) => ({
    url: async () => url,
    expect: async () => {},
    evaluate: async predicate => {
      if (predicate.name === 'clickUniqueSend') {
        sent = draft;
        return true;
      }
      return { login: false, writable: true, draft, sendReady: true, count: 0, tail: '', stop: false };
    },
    act: async action => { draft = action.value; },
    close: async () => { closed = true; },
  }) } };
  const [result] = await askCouncil(browser, { providers: ['chatgpt'], prompt: 'new question', timeoutMs: 1000 });
  assert.equal(result.status, 'failed');
  assert.equal(sent, 'new question');
  assert.equal(closed, true);
});

test('a real timeout path preserves a sibling response and never resends', async () => {
  const tabs = [];
  const browser = { tabs: { new: async url => {
    const succeeds = new URL(url).hostname === 'gemini.google.com';
    let draft = '';
    let sends = 0;
    let polls = 0;
    let closed = false;
    const tab = {
      url: async () => url,
      expect: async () => {},
      act: async action => {
        if (action.action === 'fill') draft = action.value;
        if (action.action === 'click') { sends += 1; draft = ''; }
      },
      evaluate: async predicate => {
        if (predicate.name === 'clickUniqueSend') {
          sends += 1;
          draft = '';
          return true;
        }
        if (sends) polls += 1;
        return {
          login: false, writable: true, draft, sendReady: Boolean(draft),
          stop: succeeds && polls === 1,
          count: succeeds && polls > 0 ? 1 : 0,
          tail: succeeds && polls > 0 ? 'complete answer' : '',
        };
      },
      close: async () => { closed = true; },
      getResult: () => ({ sends, closed }),
    };
    tabs.push(tab);
    return tab;
  } } };
  const rows = await askCouncil(browser, { providers: ['gemini', 'chatgpt'], prompt: 'test', timeoutMs: 2300 });
  assert.equal(rows[0].status, 'confirmed');
  assert.equal(rows[0].answer, 'complete answer');
  assert.equal(rows[1].status, 'failed');
  assert.match(rows[1].reason, /Timed out/);
  assert.deepEqual(tabs.map(tab => tab.getResult()), [{ sends: 1, closed: true }, { sends: 1, closed: true }]);
});
