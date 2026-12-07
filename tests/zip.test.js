import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZipWriter, crc32 } from '../page/zip.js';

const PYTHON_AVAILABLE = (() => {
  try {
    execFileSync('python', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const PY_SCRIPT = [
  'import json, sys, zipfile',
  'with zipfile.ZipFile(sys.argv[1]) as z:',
  '    names = z.namelist()',
  '    contents = {n: z.read(n).decode("utf-8") for n in names}',
  '    testzip = z.testzip()',
  'print(json.dumps({"testzip": testzip, "names": names, "contents": contents}))',
].join('\n');

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const END_RECORD_SIZE = 22;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bigConversation() {
  const messages = Array.from({ length: 400 }, (_, i) => ({
    uuid: `m-${i}`,
    sender: i % 2 ? 'human' : 'assistant',
    text: 'The same sentence again and again, with the same words. '.repeat(3),
  }));
  return JSON.stringify({ uuid: 'c1', name: 'Repetitive', chat_messages: messages });
}

async function streamBytes(stream) {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function findEndRecord(view) {
  for (let at = view.byteLength - END_RECORD_SIZE; at >= 0; at--) {
    if (view.getUint32(at, true) === SIG_END) return at;
  }
  throw new Error('no end of central directory record');
}

async function readZip(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const end = findEndRecord(view);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const entries = [];
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(at, true), SIG_CENTRAL);
    const nameLength = view.getUint16(at + 28, true);
    const central = {
      needed: view.getUint16(at + 6, true),
      flags: view.getUint16(at + 8, true),
      method: view.getUint16(at + 10, true),
      crc: view.getUint32(at + 16, true),
      compressedSize: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      offset: view.getUint32(at + 42, true),
    };
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);

    const localAt = central.offset;
    assert.equal(view.getUint32(localAt, true), SIG_LOCAL);
    const localNameLength = view.getUint16(localAt + 26, true);
    const local = {
      needed: view.getUint16(localAt + 4, true),
      flags: view.getUint16(localAt + 6, true),
      method: view.getUint16(localAt + 8, true),
      crc: view.getUint32(localAt + 14, true),
      compressedSize: view.getUint32(localAt + 18, true),
      size: view.getUint32(localAt + 22, true),
    };
    const localName = decoder.decode(bytes.subarray(localAt + 30, localAt + 30 + localNameLength));
    const dataAt = localAt + 30 + localNameLength + view.getUint16(localAt + 28, true);
    const data = bytes.subarray(dataAt, dataAt + local.compressedSize);
    entries.push({ name, localName, central, local, data });
  }
  return entries;
}

async function contents(entry) {
  if (entry.central.method === 0) return entry.data;
  assert.equal(entry.central.method, 8);
  return streamBytes(new Blob([entry.data]).stream().pipeThrough(new DecompressionStream('deflate-raw')));
}

test('crc32 of "123456789" is 0xCBF43926', () => {
  assert.equal(crc32(encoder.encode('123456789')), 0xcbf43926);
});

test('crc32 of empty input is 0', () => {
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test('archive opens in Python zipfile with intact names and contents', { skip: PYTHON_AVAILABLE ? false : 'python not on PATH' }, async () => {
  const manifest = JSON.stringify({ format: 'beneath-chat-export', formatVersion: 1 });
  const expected = {
    'manifest.json': manifest,
    'conversations/a.json': '{"uuid":"a"}',
    'conversations/ää.json': '{"uuid":"ää"}',
    'conversations/big.json': bigConversation(),
    'conversations/empty.json': '',
  };
  const zip = new ZipWriter({ date: new Date(2026, 11, 7, 18, 0, 0) });
  await zip.add('manifest.json', manifest);
  await zip.add('conversations/a.json', expected['conversations/a.json']);
  await zip.add('conversations/ää.json', expected['conversations/ää.json']);
  await zip.add('conversations/big.json', expected['conversations/big.json']);
  await zip.add('conversations/empty.json', new Uint8Array(0));

  const dir = mkdtempSync(join(tmpdir(), 'beneath-zip-'));
  try {
    const path = join(dir, 'out.zip');
    writeFileSync(path, Buffer.from(await zip.toBlob().arrayBuffer()));
    const out = JSON.parse(execFileSync('python', ['-I', '-c', PY_SCRIPT, path], { encoding: 'utf8' }));
    assert.equal(out.testzip, null);
    assert.deepEqual(out.names, Object.keys(expected));
    assert.deepEqual(out.contents, expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a large repetitive JSON entry is deflated and reads back intact with the right CRC', async () => {
  const json = bigConversation();
  const bytes = encoder.encode(json);
  const zip = new ZipWriter({ date: new Date(2026, 11, 7, 18, 0, 0) });
  await zip.add('conversations/c1.json', json);
  const [entry] = await readZip(zip.toBlob());
  assert.equal(entry.name, 'conversations/c1.json');
  assert.equal(entry.central.method, 8);
  assert.equal(entry.central.size, bytes.length);
  assert.ok(entry.central.compressedSize < entry.central.size, 'compressed size is not smaller');
  const out = await contents(entry);
  assert.deepEqual(out, bytes);
  assert.equal(crc32(out), entry.central.crc);
  assert.equal(entry.central.crc, crc32(bytes));
});

test('a tiny entry that deflate would grow is stored', async () => {
  const zip = new ZipWriter();
  await zip.add('a.json', 'x');
  const [entry] = await readZip(zip.toBlob());
  assert.equal(entry.central.method, 0);
  assert.equal(entry.central.compressedSize, entry.central.size);
  assert.deepEqual(await contents(entry), encoder.encode('x'));
});

test('local header and central directory agree on method, sizes and CRC', async () => {
  const zip = new ZipWriter({ date: new Date(2026, 0, 1) });
  await zip.add('conversations/big.json', bigConversation());
  await zip.add('conversations/tiny.json', 'x');
  await zip.add('conversations/empty.json', new Uint8Array(0));
  await zip.add('manifest.json', JSON.stringify({ format: 'beneath-chat-export' }));
  const entries = await readZip(zip.toBlob());
  assert.deepEqual(entries.map((entry) => entry.name), [
    'conversations/big.json',
    'conversations/tiny.json',
    'conversations/empty.json',
    'manifest.json',
  ]);
  assert.deepEqual(entries.slice(0, 3).map((entry) => entry.central.method), [8, 0, 0]);
  for (const entry of entries) {
    assert.equal(entry.localName, entry.name);
    assert.equal(entry.local.method, entry.central.method);
    assert.equal(entry.local.compressedSize, entry.central.compressedSize);
    assert.equal(entry.local.size, entry.central.size);
    assert.equal(entry.local.crc, entry.central.crc);
    assert.equal(entry.local.flags, entry.central.flags);
    assert.equal(entry.local.needed, 20);
    assert.equal(entry.central.needed, 20);
    assert.equal(entry.data.length, entry.central.compressedSize);
  }
});

test('add rejects on duplicate name', async () => {
  const zip = new ZipWriter();
  await zip.add('a.json', '1');
  await assert.rejects(zip.add('a.json', '2'), Error);
});

test('two concurrent adds of one name: only the first is written', async () => {
  const zip = new ZipWriter();
  const results = await Promise.allSettled([zip.add('a.json', '1'), zip.add('a.json', '2')]);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  assert.equal((await readZip(zip.toBlob())).length, 1);
});

test('add rejects on "../x"', async () => {
  await assert.rejects(new ZipWriter().add('../x', 'data'), Error);
});

test('add rejects on "/x"', async () => {
  await assert.rejects(new ZipWriter().add('/x', 'data'), Error);
});

test('add rejects on empty name', async () => {
  await assert.rejects(new ZipWriter().add('', 'data'), Error);
});

test('blob size matches headers, data and directory for one tiny entry', async () => {
  const zip = new ZipWriter({ date: new Date(2026, 0, 1) });
  await zip.add('a', 'b');
  const blob = zip.toBlob();
  assert.equal(blob.size, 30 + 1 + 1 + (46 + 1) + 22);
  assert.equal(blob.size, 101);
  assert.equal(blob.type, 'application/zip');
});
