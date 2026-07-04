import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLineIndex, readLines } from '../src/fileIndex.js';

function withFixture(content: string, fn: (filePath: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'bigfile-viewer-fileindex-'));
  const filePath = join(dir, 'fixture.txt');
  writeFileSync(filePath, content);
  return Promise.resolve(fn(filePath)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('buildLineIndex records the byte offset of every line start on a multi-line fixture', async () => {
  await withFixture('alpha\nbeta\ngamma\n', async (filePath) => {
    const index = await buildLineIndex(filePath);
    assert.deepEqual(index.lineStartOffsets, [0, 6, 11]);
    assert.equal(index.totalBytes, 17);
  });
});

test('buildLineIndex handles a file with no trailing newline', async () => {
  await withFixture('alpha\nbeta\ngamma', async (filePath) => {
    const index = await buildLineIndex(filePath);
    assert.deepEqual(index.lineStartOffsets, [0, 6, 11]);
    assert.equal(index.totalBytes, 16);
  });
});

test('buildLineIndex handles an empty file', async () => {
  await withFixture('', async (filePath) => {
    const index = await buildLineIndex(filePath);
    assert.deepEqual(index.lineStartOffsets, []);
    assert.equal(index.totalBytes, 0);
  });
});

test('buildLineIndex handles a file that is a single newline', async () => {
  await withFixture('\n', async (filePath) => {
    const index = await buildLineIndex(filePath);
    assert.deepEqual(index.lineStartOffsets, [0]);
    assert.equal(index.totalBytes, 1);
  });
});

test('buildLineIndex gives identical results regardless of chunk size', async () => {
  const lines: string[] = [];
  for (let i = 0; i < 500; i++) {
    lines.push(`line number ${i} with some padding text to add bytes`);
  }
  const content = lines.join('\n') + '\n';
  await withFixture(content, async (filePath) => {
    const bigChunk = await buildLineIndex(filePath, 1024 * 1024);
    const tinyChunk = await buildLineIndex(filePath, 7); // force many small reads across boundaries
    assert.deepEqual(tinyChunk.lineStartOffsets, bigChunk.lineStartOffsets);
    assert.equal(tinyChunk.totalBytes, bigChunk.totalBytes);
    assert.equal(bigChunk.lineStartOffsets.length, 500);
  });
});

test('readLines returns an exact sub-range of lines by seeking, not reading the whole file', async () => {
  await withFixture('alpha\nbeta\ngamma\ndelta\nepsilon\n', async (filePath) => {
    const index = await buildLineIndex(filePath);
    const lines = await readLines(filePath, index, 1, 3);
    assert.deepEqual(lines, ['beta', 'gamma']);
  });
});

test('readLines returns the final line even without a trailing newline', async () => {
  await withFixture('alpha\nbeta\ngamma', async (filePath) => {
    const index = await buildLineIndex(filePath);
    const lines = await readLines(filePath, index, 0, 3);
    assert.deepEqual(lines, ['alpha', 'beta', 'gamma']);
  });
});

test('readLines returns an empty array for an out-of-range request', async () => {
  await withFixture('alpha\nbeta\n', async (filePath) => {
    const index = await buildLineIndex(filePath);
    const lines = await readLines(filePath, index, 5, 10);
    assert.deepEqual(lines, []);
  });
});
