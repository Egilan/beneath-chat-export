import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BridgeClient, BridgeError, BridgeUnavailableError } from '../page/bridge-client.js';

function fakeChrome({ tabs = [], focusedWindowId = null, responders = {}, closed = [] }) {
  const sent = [];
  const chromeApi = {
    sent,
    tabs: {
      async query(filter) {
        return tabs.filter(
          (tab) =>
            (filter.active === undefined || tab.active === filter.active) &&
            (!filter.lastFocusedWindow || tab.windowId === focusedWindowId),
        );
      },
      async sendMessage(tabId, message) {
        sent.push({ tabId, message });
        if (closed.includes(tabId)) throw new Error('Could not establish connection. Receiving end does not exist.');
        const responder = responders[tabId];
        return responder ? responder(message) : undefined;
      },
    },
  };
  return chromeApi;
}

const pingOk = (orgId) => () => ({ ok: true, data: { orgId } });

test('connect picks the active tab of the last focused window', async () => {
  const chrome = fakeChrome({
    tabs: [
      { id: 1, windowId: 10, active: true, lastAccessed: 100 },
      { id: 2, windowId: 20, active: true, lastAccessed: 500 },
      { id: 3, windowId: 10, active: false, lastAccessed: 900 },
    ],
    focusedWindowId: 10,
    responders: { 1: pingOk('org-1'), 2: pingOk('org-2'), 3: pingOk('org-3') },
  });
  const client = await BridgeClient.connect(chrome);
  assert.equal(client.orgId, 'org-1');
  assert.equal(chrome.sent[0].tabId, 1);
  assert.deepEqual(chrome.sent[0].message, { type: 'ping' });
  assert.equal(chrome.sent.length, 1);
});

test('connect falls back to the most recently accessed tab that answers', async () => {
  const chrome = fakeChrome({
    tabs: [
      { id: 1, windowId: 10, active: true, lastAccessed: 100 },
      { id: 2, windowId: 20, active: false, lastAccessed: 300 },
      { id: 3, windowId: 30, active: false, lastAccessed: 200 },
    ],
    focusedWindowId: 10,
    responders: { 2: pingOk('org-2'), 3: pingOk('org-3') },
  });
  const client = await BridgeClient.connect(chrome);
  assert.equal(client.orgId, 'org-2');
  assert.deepEqual(
    chrome.sent.map((s) => s.tabId),
    [1, 2],
  );
  await client.listConversations();
  assert.equal(chrome.sent.at(-1).tabId, 2);
});

test('connect throws BridgeError 401 when not signed in', async () => {
  const chrome = fakeChrome({
    tabs: [{ id: 1, windowId: 10, active: true, lastAccessed: 100 }],
    focusedWindowId: 10,
    responders: { 1: () => ({ ok: false, status: 401, error: 'no org' }) },
  });
  await assert.rejects(BridgeClient.connect(chrome), (error) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.status, 401);
    assert.equal(error.message, 'Not signed in to claude.ai');
    return true;
  });
});

test('connect throws BridgeUnavailableError when there are no claude.ai tabs', async () => {
  const chrome = fakeChrome({ tabs: [] });
  await assert.rejects(BridgeClient.connect(chrome), BridgeUnavailableError);
});

test('connect throws BridgeUnavailableError when no tab answers', async () => {
  const chrome = fakeChrome({
    tabs: [
      { id: 1, windowId: 10, active: true, lastAccessed: 100 },
      { id: 2, windowId: 20, active: false, lastAccessed: 50 },
    ],
    focusedWindowId: 10,
    closed: [2],
  });
  await assert.rejects(BridgeClient.connect(chrome), BridgeUnavailableError);
  assert.deepEqual(
    chrome.sent.map((s) => s.tabId),
    [1, 2],
  );
});

test('request returns data for ok answers and sends the request unchanged', async () => {
  const chrome = fakeChrome({
    tabs: [{ id: 1, windowId: 10, active: true, lastAccessed: 100 }],
    focusedWindowId: 10,
    responders: {
      1: (message) => {
        if (message.type === 'ping') return { ok: true, data: { orgId: 'org-1' } };
        return { ok: true, data: [{ uuid: 'c1' }] };
      },
    },
  });
  const client = await BridgeClient.connect(chrome);
  assert.deepEqual(await client.listConversations(), [{ uuid: 'c1' }]);
  assert.deepEqual(chrome.sent.at(-1).message, { type: 'listConversations' });
});

test('request sends the right payload for each method', async () => {
  const chrome = fakeChrome({
    tabs: [{ id: 1, windowId: 10, active: true, lastAccessed: 100 }],
    focusedWindowId: 10,
    responders: { 1: (message) => (message.type === 'ping' ? { ok: true, data: { orgId: 'o' } } : { ok: true, data: null }) },
  });
  const client = await BridgeClient.connect(chrome);
  await client.listProjects();
  await client.getProject('p1');
  await client.listProjectConversations('p2');
  await client.getConversation('c3');
  assert.deepEqual(
    chrome.sent.slice(1).map((s) => s.message),
    [
      { type: 'listProjects' },
      { type: 'getProject', projectUuid: 'p1' },
      { type: 'listProjectConversations', projectUuid: 'p2' },
      { type: 'getConversation', conversationUuid: 'c3' },
    ],
  );
});

test('request throws BridgeError for error answers', async () => {
  const chrome = fakeChrome({
    tabs: [{ id: 1, windowId: 10, active: true, lastAccessed: 100 }],
    focusedWindowId: 10,
    responders: {
      1: (message) =>
        message.type === 'ping'
          ? { ok: true, data: { orgId: 'o' } }
          : { ok: false, status: 500, error: 'HTTP 500 from claude.ai' },
    },
  });
  const client = await BridgeClient.connect(chrome);
  await assert.rejects(client.getConversation('c1'), (error) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.status, 500);
    assert.equal(error.message, 'HTTP 500 from claude.ai');
    return true;
  });
});

test('request throws BridgeUnavailableError when the tab does not answer', async () => {
  const chrome = fakeChrome({
    tabs: [{ id: 1, windowId: 10, active: true, lastAccessed: 100 }],
    focusedWindowId: 10,
    responders: { 1: (message) => (message.type === 'ping' ? { ok: true, data: { orgId: 'o' } } : undefined) },
  });
  const client = await BridgeClient.connect(chrome);
  await assert.rejects(client.listConversations(), BridgeUnavailableError);
});

test('request throws BridgeUnavailableError when sendMessage rejects', async () => {
  const chrome = fakeChrome({
    tabs: [{ id: 1, windowId: 10, active: true, lastAccessed: 100 }],
    focusedWindowId: 10,
    responders: { 1: (message) => (message.type === 'ping' ? { ok: true, data: { orgId: 'o' } } : undefined) },
  });
  const client = await BridgeClient.connect(chrome);
  chrome.tabs.sendMessage = async () => {
    throw new Error('The message port closed before a response was received.');
  };
  await assert.rejects(client.listConversations(), BridgeUnavailableError);
});
