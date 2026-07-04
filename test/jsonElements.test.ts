import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanJsonArrayElements, buildJsonArrayIndex, readJsonElements } from '../src/jsonElements.js';

function withFixture(content: string, fn: (filePath: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'bigfile-viewer-jsonels-'));
  const filePath = join(dir, 'fixture.json');
  writeFileSync(filePath, content);
  return Promise.resolve(fn(filePath)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

// A deliberately tricky fixture: nested objects and arrays inside elements,
// and a string value containing escaped quotes plus literal braces/brackets
// that must NOT be mistaken for structural depth changes.
const TRICKY_JSON =
  '[{"a":1,"nested":{"x":[1,2,3]}},' +
  '{"note":"contains \\"quotes\\" and {braces} and [brackets]"},' +
  '"plain string",42,[1,[2,3]],null]';

test('scanJsonArrayElements finds the exact byte range of every top-level element', () => {
  const buf = Buffer.from(TRICKY_JSON, 'utf8');
  const ranges = scanJsonArrayElements(buf);
  assert.equal(ranges.length, 6);

  const expected = JSON.parse(TRICKY_JSON);
  const actual = ranges.map((r) => JSON.parse(buf.subarray(r.start, r.end).toString('utf8')));
  assert.deepEqual(actual, expected);
});

test('scanJsonArrayElements does not let braces/brackets inside a string affect nesting depth', () => {
  const buf = Buffer.from(TRICKY_JSON, 'utf8');
  const ranges = scanJsonArrayElements(buf);
  const noteElementText = buf.subarray(ranges[1].start, ranges[1].end).toString('utf8');
  const parsed = JSON.parse(noteElementText) as { note: string };
  assert.equal(parsed.note, 'contains "quotes" and {braces} and [brackets]');
});

test('scanJsonArrayElements handles an empty array', () => {
  const ranges = scanJsonArrayElements(Buffer.from('[]', 'utf8'));
  assert.deepEqual(ranges, []);
});

test('scanJsonArrayElements handles whitespace between elements and around brackets', () => {
  const buf = Buffer.from('[\n  1,\n  2,\n  3\n]', 'utf8');
  const ranges = scanJsonArrayElements(buf);
  const values = ranges.map((r) => JSON.parse(buf.subarray(r.start, r.end).toString('utf8')));
  assert.deepEqual(values, [1, 2, 3]);
});

test('buildJsonArrayIndex over a file gives the same ranges regardless of chunk size', async () => {
  await withFixture(TRICKY_JSON, async (filePath) => {
    const bigChunk = await buildJsonArrayIndex(filePath, 1024 * 1024);
    const tinyChunk = await buildJsonArrayIndex(filePath, 5); // forces splits mid-string and mid-escape
    assert.deepEqual(tinyChunk.elements, bigChunk.elements);
    assert.equal(bigChunk.elements.length, 6);
  });
});

test('readJsonElements seeks a byte range and parses only the requested elements', async () => {
  await withFixture(TRICKY_JSON, async (filePath) => {
    const index = await buildJsonArrayIndex(filePath);
    const values = await readJsonElements(filePath, index, 2, 4);
    assert.deepEqual(values, ['plain string', 42]);
  });
});
