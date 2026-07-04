/**
 * Streaming top-level-array-element boundary scanner for large JSON files.
 *
 * Scope: this module is intentionally limited to the common "huge top-level
 * array of objects" shape, e.g. `[{...}, {...}, ...]`. It is NOT a general
 * JSON parser and does not attempt to index arbitrary, deeply-nested JSON
 * documents whose root is an object rather than an array. That scope is
 * exactly what makes it possible to index a multi-gigabyte file in a single
 * streaming pass, in fixed-size byte chunks, without ever parsing (or even
 * holding) the whole document in memory: it only tracks brace/bracket
 * nesting depth and string/escape state, looking for the byte offsets where
 * each top-level array element starts and ends.
 *
 * Once the index exists, `readJsonElements` seeks to the byte range for the
 * requested elements, reads only that slice, and calls `JSON.parse` on each
 * element's own substring (every top-level array element is itself a
 * complete, independently-parseable JSON value).
 *
 * This file has no dependency on the `vscode` API so it can be unit tested
 * with plain `node --test`.
 */

import { createReadStream } from 'node:fs';
import { readByteRange } from './fileIndex.js';

const QUOTE_BYTE = 0x22; // "
const BACKSLASH_BYTE = 0x5c; // backslash
const OPEN_BRACE_BYTE = 0x7b; // {
const CLOSE_BRACE_BYTE = 0x7d; // }
const OPEN_BRACKET_BYTE = 0x5b; // [
const CLOSE_BRACKET_BYTE = 0x5d; // ]
const COMMA_BYTE = 0x2c; // ,

function isWhitespaceByte(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

export interface JsonElementRange {
  /** Byte offset of the first byte of the element (inclusive). */
  start: number;
  /** Byte offset just past the last byte of the element (exclusive). */
  end: number;
}

export interface JsonArrayIndex {
  elements: JsonElementRange[];
  totalBytes: number;
}

type ScanPhase = 'before-array' | 'in-array' | 'done';

interface ScannerState {
  phase: ScanPhase;
  depth: number;
  inString: boolean;
  escaped: boolean;
  haveStart: boolean;
  elementStart: number;
  globalOffset: number;
  elements: JsonElementRange[];
}

function createScannerState(): ScannerState {
  return {
    phase: 'before-array',
    depth: 0,
    inString: false,
    escaped: false,
    haveStart: false,
    elementStart: -1,
    globalOffset: 0,
    elements: [],
  };
}

/** Process one chunk of bytes, mutating `state` in place. */
function scanChunk(buf: Buffer, state: ScannerState): void {
  for (let i = 0; i < buf.length; i++) {
    const pos = state.globalOffset + i;
    const b = buf[i];

    if (state.phase === 'before-array') {
      if (isWhitespaceByte(b)) {
        continue;
      }
      if (b === OPEN_BRACKET_BYTE) {
        state.depth = 1;
        state.phase = 'in-array';
        continue;
      }
      throw new Error(`Expected top-level JSON array ('[') at byte offset ${pos}`);
    }

    if (state.phase === 'done') {
      continue; // ignore any trailing bytes after the closing ']'
    }

    // phase === 'in-array'
    if (state.inString) {
      if (state.escaped) {
        state.escaped = false;
      } else if (b === BACKSLASH_BYTE) {
        state.escaped = true;
      } else if (b === QUOTE_BYTE) {
        state.inString = false;
      }
      continue;
    }

    if (b === QUOTE_BYTE) {
      if (!state.haveStart) {
        state.elementStart = pos;
        state.haveStart = true;
      }
      state.inString = true;
      continue;
    }

    if (isWhitespaceByte(b) && !state.haveStart) {
      continue; // whitespace between elements
    }

    if (b === OPEN_BRACE_BYTE || b === OPEN_BRACKET_BYTE) {
      if (!state.haveStart) {
        state.elementStart = pos;
        state.haveStart = true;
      }
      state.depth++;
      continue;
    }

    if (b === CLOSE_BRACE_BYTE) {
      state.depth--;
      continue;
    }

    if (b === CLOSE_BRACKET_BYTE) {
      state.depth--;
      if (state.depth === 0) {
        if (state.haveStart) {
          state.elements.push({ start: state.elementStart, end: pos });
          state.haveStart = false;
        }
        state.phase = 'done';
      }
      continue;
    }

    if (b === COMMA_BYTE && state.depth === 1) {
      if (state.haveStart) {
        state.elements.push({ start: state.elementStart, end: pos });
        state.haveStart = false;
      }
      continue;
    }

    // Any other byte (digits, letters of true/false/null, etc.)
    if (!state.haveStart) {
      state.elementStart = pos;
      state.haveStart = true;
    }
  }

  state.globalOffset += buf.length;
}

/**
 * Scan an in-memory buffer (e.g. a small fixture, or a file already read in
 * full) and return the byte range of every top-level array element.
 */
export function scanJsonArrayElements(buffer: Buffer): JsonElementRange[] {
  const state = createScannerState();
  scanChunk(buffer, state);
  return state.elements;
}

/**
 * Scan `filePath` once, in fixed-size chunks, recording the byte range of
 * every top-level array element without ever holding the whole file in
 * memory.
 */
export function buildJsonArrayIndex(filePath: string, chunkSize = 1024 * 1024): Promise<JsonArrayIndex> {
  return new Promise((resolve, reject) => {
    const state = createScannerState();
    const stream = createReadStream(filePath, { highWaterMark: chunkSize });

    stream.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      try {
        scanChunk(buf, state);
      } catch (err) {
        stream.destroy();
        reject(err);
      }
    });

    stream.on('end', () => {
      resolve({ elements: state.elements, totalBytes: state.globalOffset });
    });

    stream.on('error', reject);
  });
}

/**
 * Return parsed values for elements `[startIdx, endIdxExclusive)` by seeking
 * directly to their byte range and parsing only that slice of the file.
 */
export async function readJsonElements(
  filePath: string,
  index: JsonArrayIndex,
  startIdx: number,
  endIdxExclusive: number
): Promise<unknown[]> {
  const total = index.elements.length;
  const clampedEnd = Math.min(endIdxExclusive, total);
  if (startIdx < 0 || startIdx >= clampedEnd) {
    return [];
  }

  const first = index.elements[startIdx];
  const last = index.elements[clampedEnd - 1];
  const buffer = await readByteRange(filePath, first.start, last.end - first.start);

  const results: unknown[] = [];
  for (let i = startIdx; i < clampedEnd; i++) {
    const el = index.elements[i];
    const text = buffer.subarray(el.start - first.start, el.end - first.start).toString('utf8');
    results.push(JSON.parse(text));
  }
  return results;
}
