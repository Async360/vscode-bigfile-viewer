import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCsvText, buildCsvRowIndex, readCsvRows } from '../src/csvRows.js';

function withFixture(content: string, fn: (filePath: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'bigfile-viewer-csvrows-'));
  const filePath = join(dir, 'fixture.csv');
  writeFileSync(filePath, content);
  return Promise.resolve(fn(filePath)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('parseCsvText splits plain comma-separated rows', () => {
  const rows = parseCsvText('a,b,c\n1,2,3\n');
  assert.deepEqual(rows, [
    ['a', 'b', 'c'],
    ['1', '2', '3'],
  ]);
});

test('parseCsvText keeps a comma inside a quoted field as part of the field', () => {
  const rows = parseCsvText('name,note\nphil,"likes, commas"\n');
  assert.deepEqual(rows, [
    ['name', 'note'],
    ['phil', 'likes, commas'],
  ]);
});

test('parseCsvText keeps an embedded newline inside a quoted field as part of the field', () => {
  const rows = parseCsvText('name,note\nphil,"line one\nline two"\nother,fine\n');
  assert.deepEqual(rows, [
    ['name', 'note'],
    ['phil', 'line one\nline two'],
    ['other', 'fine'],
  ]);
});

test('parseCsvText unescapes doubled quotes inside a quoted field', () => {
  const rows = parseCsvText('quote\n"she said ""hi"" to me"\n');
  assert.deepEqual(rows, [['quote'], ['she said "hi" to me']]);
});

test('parseCsvText includes the final row when the file has no trailing newline', () => {
  const rows = parseCsvText('a,b\n1,2');
  assert.deepEqual(rows, [
    ['a', 'b'],
    ['1', '2'],
  ]);
});

test('buildCsvRowIndex finds row-start offsets that skip over an embedded newline in a quoted field', async () => {
  // A naive newline-count-as-row-count approach would see 3 newline-delimited
  // chunks here even though there are only 2 real rows.
  const content = 'name,note\nphil,"line one\nline two"\n';
  await withFixture(content, async (filePath) => {
    const index = await buildCsvRowIndex(filePath);
    assert.equal(index.rowStartOffsets.length, 2);
    assert.deepEqual(index.rowStartOffsets, [0, 10]);
  });
});

test('buildCsvRowIndex is correct no matter where chunk boundaries fall inside quoted fields', async () => {
  const content = 'a,b\n"she said ""hi"" today",2\nplain,3\n';
  await withFixture(content, async (filePath) => {
    for (let chunkSize = 1; chunkSize <= 12; chunkSize++) {
      const index = await buildCsvRowIndex(filePath, chunkSize);
      assert.equal(index.rowStartOffsets.length, 3, `expected 3 rows with chunkSize=${chunkSize}`);
    }
  });
});

test('readCsvRows seeks to a byte range and parses only the requested rows', async () => {
  const content = 'name,note\nphil,"line one\nline two"\nother,fine\nthird,row\n';
  await withFixture(content, async (filePath) => {
    const index = await buildCsvRowIndex(filePath);
    const rows = await readCsvRows(filePath, index, 1, 3);
    assert.deepEqual(rows, [
      ['phil', 'line one\nline two'],
      ['other', 'fine'],
    ]);
  });
});

test('buildCsvRowIndex reports zero rows for an empty file', async () => {
  await withFixture('', async (filePath) => {
    const index = await buildCsvRowIndex(filePath);
    assert.deepEqual(index.rowStartOffsets, []);
  });
});

test('buildCsvRowIndex handles a CRLF row terminator no matter where the chunk boundary falls', async () => {
  const content = 'a,b\r\n1,2\r\n3,4\r\n';
  await withFixture(content, async (filePath) => {
    const reference = await buildCsvRowIndex(filePath, 1024 * 1024);
    assert.equal(reference.rowStartOffsets.length, 3);
    for (let chunkSize = 1; chunkSize <= content.length + 1; chunkSize++) {
      const index = await buildCsvRowIndex(filePath, chunkSize);
      assert.deepEqual(
        index.rowStartOffsets,
        reference.rowStartOffsets,
        `expected matching row starts with chunkSize=${chunkSize}`
      );
    }
  });
});
