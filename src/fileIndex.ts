/**
 * Byte-offset line index for plain text / log / line-oriented files.
 *
 * This module never reads a whole file into memory. `buildLineIndex` makes a
 * single streaming pass over the file in fixed-size byte chunks (via
 * `fs.createReadStream` with an explicit `highWaterMark`) and records only
 * the byte offset where each line begins. Once that small index exists,
 * `readLines` can seek directly to an arbitrary range of lines and read just
 * those bytes, regardless of how large the file is.
 *
 * Line semantics: lines are split on `\n` (byte 0x0A). A trailing `\n` at the
 * very end of the file terminates the last line rather than starting a new,
 * phantom empty line -- i.e. "a\nb\n" is 2 lines, not 3. A file with no
 * trailing newline still has its final line counted. An empty file has 0
 * lines. This matches the behavior most editors and `wc -l`-style tools use.
 *
 * This file has no dependency on the `vscode` API so it can be unit tested
 * with plain `node --test`.
 */

import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';

const NEWLINE_BYTE = 0x0a;

export interface LineIndex {
  /** Byte offset of the first byte of each line, in ascending order. */
  lineStartOffsets: number[];
  /** Total size of the file in bytes. */
  totalBytes: number;
}

/**
 * Scan `filePath` once, in fixed-size chunks, recording the byte offset of
 * every line start. Never buffers more than one chunk at a time.
 */
export function buildLineIndex(filePath: string, chunkSize = 1024 * 1024): Promise<LineIndex> {
  return new Promise((resolve, reject) => {
    const lineStartOffsets: number[] = [];
    let globalOffset = 0;
    let sawAnyByte = false;

    const stream = createReadStream(filePath, { highWaterMark: chunkSize });

    stream.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (!sawAnyByte && buf.length > 0) {
        lineStartOffsets.push(0);
        sawAnyByte = true;
      }
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === NEWLINE_BYTE) {
          lineStartOffsets.push(globalOffset + i + 1);
        }
      }
      globalOffset += buf.length;
    });

    stream.on('end', () => {
      // If the file ends exactly on a newline, the offset we pushed for
      // "the line after it" doesn't actually exist -- drop that phantom entry.
      if (lineStartOffsets.length > 0 && lineStartOffsets[lineStartOffsets.length - 1] === globalOffset) {
        lineStartOffsets.pop();
      }
      resolve({ lineStartOffsets, totalBytes: globalOffset });
    });

    stream.on('error', reject);
  });
}

/**
 * Read exactly `length` bytes starting at `start` from `filePath`, without
 * reading anything else in the file.
 */
export async function readByteRange(filePath: string, start: number, length: number): Promise<Buffer> {
  if (length <= 0) {
    return Buffer.alloc(0);
  }
  const fileHandle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await fileHandle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await fileHandle.close();
  }
}

/**
 * Return the number of indexed lines.
 */
export function lineCount(index: LineIndex): number {
  return index.lineStartOffsets.length;
}

/**
 * Return lines `[startLine, endLineExclusive)` by seeking directly to their
 * byte range and reading only that slice of the file.
 */
export async function readLines(
  filePath: string,
  index: LineIndex,
  startLine: number,
  endLineExclusive: number
): Promise<string[]> {
  const total = index.lineStartOffsets.length;
  const clampedEnd = Math.min(endLineExclusive, total);
  if (startLine < 0 || startLine >= clampedEnd) {
    return [];
  }

  const startOffset = index.lineStartOffsets[startLine];
  const endOffset = clampedEnd < total ? index.lineStartOffsets[clampedEnd] : index.totalBytes;

  const buffer = await readByteRange(filePath, startOffset, endOffset - startOffset);
  const text = buffer.toString('utf8');

  const rawLines = text.split('\n');
  // Our byte range always ends exactly at a line boundary unless it runs to
  // EOF with no trailing newline, so a trailing '\n' in the slice produces
  // one guaranteed-empty artifact entry from split() -- drop it.
  if (text.endsWith('\n')) {
    rawLines.pop();
  }

  return rawLines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}
