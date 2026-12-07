import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BridgeError, BridgeUnavailableError } from '../page/bridge-client.js';
import {
  toListItem,
  loadLibrary,
  filterConversations,
  groupByProject,
  mapWithConcurrency,
  exportFileName,
  exportPartFileName,
  runExport,
  CHATS_PER_PART,
} from '../page/model.js';

function fakeClient(overrides = {}) {
  const calls = [];
  const base = {
    listConversations: async () => [],
    listProjects: async () => [],
    getProject: async () => ({}),
    listProjectConversations: async () => [],
    getConversation: async () => ({}),
  };
  const client = {};
  for (const name of Object.keys(base)) {
    client[name] = async (...args) => {
      calls.push(name);
      return (overrides[name] ?? base[name])(...args);
    };
  }
  client.calls = calls;
  return client;
}

function fakeWriter() {
  const writer = {
    added: [],
    async add(name, data) {
      writer.added.push({ name, data });
    },
    toBlob() {
      return new Blob([]);
    },
  };
  return writer;
}

function item(overrides) {
  return {
    uuid: 'x',
    name: '',
    updatedAt: null,
    createdAt: null,
    isStarred: false,
    projectUuid: null,
    ...overrides,
  };
}

test('toListItem maps raw list fields', () => {
  const mapped = toListItem({
    uuid: 'c1',
    name: 'Morning',
    updated_at: '2026-01-02T03:04:05.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    is_starred: true,
    project_uuid: 'p1',
  });
  assert.deepEqual(mapped, {
    uuid: 'c1',
    name: 'Morning',
    updatedAt: new Date('2026-01-02T03:04:05.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    isStarred: true,
    projectUuid: 'p1',
  });
});

test('toListItem falls back to project.uuid and defaults missing fields', () => {
  const mapped = toListItem({ uuid: 'c2', project: { uuid: 'p9' } });
  assert.equal(mapped.name, '');
  assert.equal(mapped.updatedAt, null);
  assert.equal(mapped.createdAt, null);
  assert.equal(mapped.isStarred, false);
  assert.equal(mapped.projectUuid, 'p9');
});

test('loadLibrary path 1: project membership overrides item projectUuid', async () => {
  const progress = [];
  const client = fakeClient({
    listConversations: async () => [
      { uuid: 'c1', name: 'A', project_uuid: 'pX' },
      { uuid: 'c2', name: 'B' },
      { name: 'no uuid' },
    ],
    listProjects: async () => [
      { uuid: 'p1', name: 'Work' },
      { uuid: 'p2', name: 'Home' },
    ],
    listProjectConversations: async (uuid) => (uuid === 'p1' ? [{ uuid: 'c1' }] : [{ uuid: 'c2' }]),
  });
  const result = await loadLibrary(client, { onProgress: (p) => progress.push(p) });
  assert.equal(result.projectsKnown, true);
  assert.deepEqual(result.projects, [
    { uuid: 'p1', name: 'Work' },
    { uuid: 'p2', name: 'Home' },
  ]);
  assert.deepEqual(
    result.conversations.map((c) => [c.uuid, c.projectUuid]),
    [
      ['c1', 'p1'],
      ['c2', 'p2'],
    ],
  );
  assert.equal(client.calls.includes('getProject'), false);
  assert.equal(progress.at(-1).done, 2);
  assert.equal(progress.at(-1).total, 2);
});

test('loadLibrary path 2: projects from item project ids, one getProject failure', async () => {
  const client = fakeClient({
    listConversations: async () => [
      { uuid: 'c1', name: 'A', project_uuid: 'p1' },
      { uuid: 'c2', name: 'B', project_uuid: 'p2' },
      { uuid: 'c3', name: 'C', project_uuid: 'p1' },
      { uuid: 'c4', name: 'D' },
    ],
    listProjects: async () => {
      throw new BridgeError(500, 'boom');
    },
    getProject: async (uuid) => {
      if (uuid === 'p2') throw new BridgeError(404, 'gone');
      return { uuid, name: 'Work' };
    },
  });
  const result = await loadLibrary(client);
  assert.equal(result.projectsKnown, true);
  assert.deepEqual(
    [...result.projects].sort((a, b) => a.uuid.localeCompare(b.uuid)),
    [
      { uuid: 'p1', name: 'Work' },
      { uuid: 'p2', name: 'Unnamed project' },
    ],
  );
  assert.deepEqual(
    result.conversations.map((c) => c.projectUuid),
    ['p1', 'p2', 'p1', null],
  );
});

test('loadLibrary falls through to path 2 when a membership fetch fails', async () => {
  const client = fakeClient({
    listConversations: async () => [{ uuid: 'c1', name: 'A', project_uuid: 'p1' }],
    listProjects: async () => [{ uuid: 'p1', name: 'Work' }],
    listProjectConversations: async () => {
      throw new BridgeError(0, 'network');
    },
    getProject: async () => ({ name: 'Work' }),
  });
  const result = await loadLibrary(client);
  assert.equal(result.projectsKnown, true);
  assert.deepEqual(result.projects, [{ uuid: 'p1', name: 'Work' }]);
  assert.equal(result.conversations[0].projectUuid, 'p1');
});

test('loadLibrary path 3: flat list when projects cannot be read', async () => {
  const client = fakeClient({
    listConversations: async () => [
      { uuid: 'c1', name: 'A' },
      { uuid: 'c2', name: 'B' },
    ],
    listProjects: async () => {
      throw new BridgeError(500, 'boom');
    },
  });
  const result = await loadLibrary(client);
  assert.equal(result.projectsKnown, false);
  assert.deepEqual(result.projects, []);
  assert.deepEqual(
    result.conversations.map((c) => c.uuid),
    ['c1', 'c2'],
  );
});

test('loadLibrary propagates listConversations errors', async () => {
  const client = fakeClient({
    listConversations: async () => {
      throw new BridgeUnavailableError();
    },
  });
  await assert.rejects(loadLibrary(client), BridgeUnavailableError);
});

test('filterConversations matches title case-insensitively', () => {
  const list = [item({ uuid: 'a', name: 'Say HELLO' }), item({ uuid: 'b', name: 'Other' })];
  assert.deepEqual(
    filterConversations(list, { query: 'hello' }).map((c) => c.uuid),
    ['a'],
  );
});

test('filterConversations date range uses whole inclusive days', () => {
  const list = [
    item({ uuid: 'before', updatedAt: new Date(2026, 0, 9, 12, 0) }),
    item({ uuid: 'from-start', updatedAt: new Date(2026, 0, 10, 0, 0) }),
    item({ uuid: 'to-end', updatedAt: new Date(2026, 0, 10, 23, 59, 59) }),
    item({ uuid: 'after', updatedAt: new Date(2026, 0, 11, 0, 0) }),
    item({ uuid: 'undated', updatedAt: null }),
  ];
  const result = filterConversations(list, {
    from: new Date(2026, 0, 10, 15, 30),
    to: new Date(2026, 0, 10, 8, 0),
  });
  assert.deepEqual(
    result.map((c) => c.uuid),
    ['from-start', 'to-end'],
  );
});

test('filterConversations passes undated items only when no date is set', () => {
  const list = [item({ uuid: 'undated', updatedAt: null })];
  assert.equal(filterConversations(list).length, 1);
  assert.equal(filterConversations(list, { from: new Date(2026, 0, 1) }).length, 0);
});

test('filterConversations starredOnly', () => {
  const list = [item({ uuid: 'a', isStarred: true }), item({ uuid: 'b', isStarred: false })];
  assert.deepEqual(
    filterConversations(list, { starredOnly: true }).map((c) => c.uuid),
    ['a'],
  );
});

test('groupByProject sorts projects by name, loose chats last, newest first, skips empty projects', () => {
  const projects = [
    { uuid: 'p2', name: 'Zeta' },
    { uuid: 'p1', name: 'alpha' },
    { uuid: 'p3', name: 'Empty' },
  ];
  const conversations = [
    item({ uuid: 'loose-old', updatedAt: new Date(2026, 0, 1), projectUuid: null }),
    item({ uuid: 'z', updatedAt: new Date(2026, 0, 3), projectUuid: 'p2' }),
    item({ uuid: 'a-old', updatedAt: new Date(2026, 0, 1), projectUuid: 'p1' }),
    item({ uuid: 'a-new', updatedAt: new Date(2026, 0, 5), projectUuid: 'p1' }),
    item({ uuid: 'loose-new', updatedAt: new Date(2026, 0, 4), projectUuid: null }),
  ];
  const groups = groupByProject(conversations, projects);
  assert.deepEqual(
    groups.map((g) => [g.projectUuid, g.name]),
    [
      ['p1', 'alpha'],
      ['p2', 'Zeta'],
      [null, 'Not in a project'],
    ],
  );
  assert.deepEqual(
    groups[0].conversations.map((c) => c.uuid),
    ['a-new', 'a-old'],
  );
  assert.deepEqual(
    groups[2].conversations.map((c) => c.uuid),
    ['loose-new', 'loose-old'],
  );
});

test('mapWithConcurrency keeps order and never exceeds the limit', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const results = await mapWithConcurrency(
    items,
    3,
    async (n) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, (n % 3) * 5 + 1));
      inFlight -= 1;
      return n * 10;
    },
  );
  assert.equal(maxInFlight, 3);
  assert.deepEqual(results, items.map((n) => n * 10));
});

test('mapWithConcurrency stops starting work once aborted', async () => {
  const controller = new AbortController();
  const calls = [];
  await assert.rejects(
    mapWithConcurrency(
      [0, 1, 2, 3, 4, 5],
      1,
      async (n) => {
        calls.push(n);
        if (n === 2) controller.abort();
        return n;
      },
      controller.signal,
    ),
    { name: 'AbortError' },
  );
  assert.deepEqual(calls, [0, 1, 2]);
});

test('exportFileName uses the local date', () => {
  assert.equal(exportFileName(new Date(2026, 11, 7, 23, 30)), 'beneath-chat-export-2026-12-07.zip');
  assert.equal(exportFileName(new Date(2026, 0, 2, 0, 5)), 'beneath-chat-export-2026-01-02.zip');
});

test('runExport writes conversations and a manifest in the SPEC shape', async () => {
  const writer = fakeWriter();
  const now = new Date('2026-12-07T18:00:00.000Z');
  const raws = {
    c1: { uuid: 'c1', name: 'One', project_uuid: 'p1', chat_messages: [] },
    c2: { uuid: 'c2', name: 'Two', project_uuid: null, chat_messages: [] },
  };
  const client = fakeClient({
    getConversation: async (uuid) => {
      if (uuid === 'c3') throw new BridgeError(500, 'server');
      return raws[uuid];
    },
  });
  const progress = [];
  const result = await runExport({
    client,
    picked: ['c1', 'c2', 'c3'],
    projects: [
      { uuid: 'p1', name: 'Work' },
      { uuid: 'p2', name: 'Unused' },
    ],
    extensionVersion: '0.1.0',
    concurrency: 1,
    now: () => now,
    createWriter: async (options) => {
      assert.deepEqual(options, { date: now });
      return writer;
    },
    onProgress: (p) => progress.push(p),
  });

  assert.equal(result.parts.length, 1);
  assert.equal(result.parts[0].fileName, 'beneath-chat-export-2026-12-07.zip');
  assert.equal(result.failedCount, 1);
  assert.equal(result.parts[0].blob instanceof Blob, true);
  assert.deepEqual(progress.at(-1), { done: 3, total: 3, failed: 1 });

  const expectedManifest = {
    format: 'beneath-chat-export',
    formatVersion: 1,
    source: 'claude',
    exportedAt: '2026-12-07T18:00:00.000Z',
    extensionVersion: '0.1.0',
    projects: [{ uuid: 'p1', name: 'Work' }],
    conversations: [
      { uuid: 'c1', file: 'conversations/c1.json', projectUuid: 'p1', status: 'ok' },
      { uuid: 'c2', file: 'conversations/c2.json', projectUuid: null, status: 'ok' },
      { uuid: 'c3', file: null, projectUuid: null, status: 'failed', error: 'HTTP 500' },
    ],
  };
  assert.deepEqual(result.parts[0].manifest, expectedManifest);

  assert.deepEqual(writer.added.map((a) => a.name), [
    'conversations/c1.json',
    'conversations/c2.json',
    'manifest.json',
  ]);
  assert.equal(writer.added[0].data, JSON.stringify(raws.c1));
  assert.equal(writer.added[2].data, JSON.stringify(expectedManifest, null, 2));
});

test('runExport records invalid ids as failed without calling the client', async () => {
  const writer = fakeWriter();
  const client = fakeClient({ getConversation: async () => ({ uuid: 'ok-1' }) });
  const result = await runExport({
    client,
    picked: ['bad id', '../x', 'ok-1'],
    projects: [],
    extensionVersion: '0.1.0',
    createWriter: async () => writer,
  });
  assert.equal(client.calls.filter((c) => c === 'getConversation').length, 1);
  assert.equal(result.failedCount, 2);
  const { conversations } = result.parts[0].manifest;
  assert.deepEqual(conversations[0], {
    uuid: 'bad id',
    file: null,
    projectUuid: null,
    status: 'failed',
    error: 'Invalid id',
  });
  assert.equal(conversations[1].error, 'Invalid id');
  assert.equal(conversations[2].status, 'ok');
});

test('runExport propagates BridgeUnavailableError and creates no writer', async () => {
  let writerCreated = false;
  const client = fakeClient({
    getConversation: async () => {
      throw new BridgeUnavailableError();
    },
  });
  await assert.rejects(
    runExport({
      client,
      picked: ['c1'],
      projects: [],
      extensionVersion: '0.1.0',
      createWriter: async () => {
        writerCreated = true;
        return fakeWriter();
      },
    }),
    BridgeUnavailableError,
  );
  assert.equal(writerCreated, false);
});

test('runExport abort stops further requests and rejects', async () => {
  const controller = new AbortController();
  const client = fakeClient({
    getConversation: async (uuid) => {
      if (uuid === 'c2') controller.abort();
      return { uuid };
    },
  });
  await assert.rejects(
    runExport({
      client,
      picked: ['c1', 'c2', 'c3', 'c4'],
      projects: [],
      extensionVersion: '0.1.0',
      concurrency: 1,
      signal: controller.signal,
      createWriter: async () => fakeWriter(),
    }),
    { name: 'AbortError' },
  );
  assert.equal(client.calls.filter((c) => c === 'getConversation').length, 2);
});

test('runExport takes project membership from picked list items and skips duplicate picks', async () => {
  const writer = fakeWriter();
  const client = fakeClient({ getConversation: async (uuid) => ({ uuid }) });
  const result = await runExport({
    client,
    picked: [item({ uuid: 'c1', projectUuid: 'p1' }), item({ uuid: 'c1', projectUuid: 'p1' }), 'c2'],
    projects: [{ uuid: 'p1', name: 'Who am I?!' }],
    extensionVersion: '0.1.0',
    createWriter: async () => writer,
  });
  assert.deepEqual(result.parts[0].manifest.conversations.map((c) => [c.uuid, c.projectUuid]), [['c1', 'p1'], ['c2', null]]);
  assert.deepEqual(result.parts[0].manifest.projects, [{ uuid: 'p1', name: 'Who am I?!' }]);
  assert.equal(client.calls.filter((name) => name === 'getConversation').length, 2);
});

test('exportPartFileName uses the plain name for one part and numbered names for several', () => {
  const date = new Date(2026, 11, 7, 9, 0);
  assert.equal(exportPartFileName(date, 1, 1), 'beneath-chat-export-2026-12-07.zip');
  assert.equal(exportPartFileName(date, 1, 3), 'beneath-chat-export-2026-12-07-part-1-of-3.zip');
  assert.equal(exportPartFileName(date, 3, 3), 'beneath-chat-export-2026-12-07-part-3-of-3.zip');
});

test('CHATS_PER_PART is 500', () => {
  assert.equal(CHATS_PER_PART, 500);
});

test('runExport splits 1,201 chats into parts of 500, 500 and 201 with their own manifests', async () => {
  const writers = [];
  const picked = Array.from({ length: 1201 }, (_, i) =>
    item({ uuid: `c${i}`, projectUuid: i < 600 ? 'p1' : null }),
  );
  const client = fakeClient({ getConversation: async (uuid) => ({ uuid }) });
  const result = await runExport({
    client,
    picked,
    projects: [
      { uuid: 'p1', name: 'Work' },
      { uuid: 'p2', name: 'Unused' },
    ],
    extensionVersion: '0.1.0',
    now: () => new Date(2026, 11, 7, 18, 0),
    createWriter: async () => {
      const writer = fakeWriter();
      writers.push(writer);
      return writer;
    },
  });

  assert.equal(result.parts.length, 3);
  assert.equal(result.failedCount, 0);
  assert.deepEqual(
    result.parts.map((part) => part.fileName),
    [
      'beneath-chat-export-2026-12-07-part-1-of-3.zip',
      'beneath-chat-export-2026-12-07-part-2-of-3.zip',
      'beneath-chat-export-2026-12-07-part-3-of-3.zip',
    ],
  );
  assert.deepEqual(
    result.parts.map((part) => part.manifest.conversations.length),
    [500, 500, 201],
  );
  assert.deepEqual(
    result.parts.map((part) => [part.manifest.part, part.manifest.partCount]),
    [
      [1, 3],
      [2, 3],
      [3, 3],
    ],
  );
  assert.deepEqual(
    result.parts.map((part) => part.manifest.projects),
    [[{ uuid: 'p1', name: 'Work' }], [{ uuid: 'p1', name: 'Work' }], []],
  );
  assert.equal(result.parts[1].manifest.conversations[0].uuid, 'c500');
  assert.equal(result.parts[2].manifest.conversations.at(-1).uuid, 'c1200');

  assert.deepEqual(
    writers.map((writer) => writer.added.filter((a) => a.name.startsWith('conversations/')).length),
    [500, 500, 201],
  );
  assert.deepEqual(
    writers.map((writer) => writer.added.at(-1).name),
    ['manifest.json', 'manifest.json', 'manifest.json'],
  );
});

test('runExport counts a failed chat in its own part', async () => {
  const picked = Array.from({ length: 501 }, (_, i) => `c${i}`);
  const client = fakeClient({
    getConversation: async (uuid) => {
      if (uuid === 'c500') throw new BridgeError(500, 'server');
      return { uuid };
    },
  });
  const result = await runExport({
    client,
    picked,
    projects: [],
    extensionVersion: '0.1.0',
    createWriter: async () => fakeWriter(),
  });

  assert.equal(result.parts.length, 2);
  assert.equal(result.failedCount, 1);
  assert.equal(result.parts[0].manifest.conversations.every((c) => c.status === 'ok'), true);
  assert.deepEqual(result.parts[1].manifest.conversations, [
    { uuid: 'c500', file: null, projectUuid: null, status: 'failed', error: 'HTTP 500' },
  ]);
});

test('runExport with one part leaves part fields out of the manifest', async () => {
  const result = await runExport({
    client: fakeClient({ getConversation: async (uuid) => ({ uuid }) }),
    picked: ['c1'],
    projects: [],
    extensionVersion: '0.1.0',
    createWriter: async () => fakeWriter(),
  });
  assert.equal(result.parts.length, 1);
  assert.equal('part' in result.parts[0].manifest, false);
  assert.equal('partCount' in result.parts[0].manifest, false);
});
