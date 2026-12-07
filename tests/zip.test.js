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

test('crc32 of "123456789" is 0xCBF43926', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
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
    'conversations/empty.json': '',
  };
  const zip = new ZipWriter({ date: new Date(2026, 11, 7, 18, 0, 0) });
  zip.add('manifest.json', manifest);
  zip.add('conversations/a.json', expected['conversations/a.json']);
  zip.add('conversations/ää.json', expected['conversations/ää.json']);
  zip.add('conversations/empty.json', new Uint8Array(0));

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

test('add throws on duplicate name', () => {
  const zip = new ZipWriter();
  zip.add('a.json', '1');
  assert.throws(() => zip.add('a.json', '2'), Error);
});

test('add throws on "../x"', () => {
  assert.throws(() => new ZipWriter().add('../x', 'data'), Error);
});

test('add throws on "/x"', () => {
  assert.throws(() => new ZipWriter().add('/x', 'data'), Error);
});

test('add throws on empty name', () => {
  assert.throws(() => new ZipWriter().add('', 'data'), Error);
});

test('blob size matches headers, data and directory for one tiny entry', () => {
  const zip = new ZipWriter({ date: new Date(2026, 0, 1) });
  zip.add('a', 'b');
  const blob = zip.toBlob();
  assert.equal(blob.size, 30 + 1 + 1 + (46 + 1) + 22);
  assert.equal(blob.size, 101);
  assert.equal(blob.type, 'application/zip');
});
