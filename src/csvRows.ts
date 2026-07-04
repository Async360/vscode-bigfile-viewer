/**
 * RFC 4180-aware CSV row index and parser.
 *
 * A naive "count the newlines" approach to indexing CSV rows breaks as soon
 * as a quoted field contains an embedded newline or comma -- the newline
 * inside the quotes is not a row boundary. `buildCsvRowIndex` scans the file
 * once, in fixed-size byte chunks, tracking whether we are currently inside
 * a quoted field (and, within a quoted field, whether the previous byte was
 * a `"` that might start an escaped `""`), so it only records a row-start
 * offset at a real, unquoted row terminator.
 *
 * Once the index exists, `readCsvRows` seeks to the byte range for the
 * requested rows and hands that (and only that) slice to `parseCsvText`,
 * a pure RFC 4180 field/row splitter operating on a bounded chunk of text.
 *
 * Known limitation: this implementation assumes well-formed CSV (a quoted
 * field is always properly terminated). A file with an unterminated quote
 * will have its remaining bytes treated as part of that one field/row rather
 * than being rejected -- this module does not attempt CSV validation.
 *
 * This file has no dependency on the `vscode` API so it can be unit tested
 * with plain `node --test`.
 */

import { createReadStream } from 'node:fs';
import { readByteRange } from './fileIndex.js';

const QUOTE_BYTE = 0x22; // "
const COMMA_BYTE = 0x2c; // ,
const CR_BYTE = 0x0d; // \r
const LF_BYTE = 0x0a; // \n

export interface CsvRowIndex {
  /** Byte offset of the first byte of each row, in ascending order. */
  rowStartOffsets: number[];
  /** Total size of the file in bytes. */
  totalBytes: number;
}

/**
 * Parse a bounded chunk of CSV text (e.g. the full file, or a byte range
 * already known to contain only complete rows) into rows of fields,
 * honoring RFC 4180 quoting: a quoted field may contain commas, newlines,
 * and `""`-escaped quote characters.
 */
export function parseCsvText(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let rowHasContent = false;

  let i = 0;
  const len = text.length;

  const endField = () => {
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
    rowHasContent = false;
  };

  while (i < len) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"' && field === '') {
      inQuotes = true;
      rowHasContent = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      endField();
      rowHasContent = true;
      i += 1;
      continue;
    }
    if (ch === '\r') {
      if (text[i + 1] === '\n') {
        endRow();
        i += 2;
        continue;
      }
      endRow();
      i += 1;
      continue;
    }
    if (ch === '\n') {
      endRow();
      i += 1;
      continue;
    }

    field += ch;
    rowHasContent = true;
    i += 1;
  }

  // No trailing newline: still emit the last row if it has any content.
  if (rowHasContent || field !== '' || row.length > 0) {
    endRow();
  }

  return rows;
}

/**
 * Scan `filePath` once, in fixed-size chunks, recording the byte offset of
 * every CSV row start, honoring quoted fields so an embedded newline or
 * comma inside quotes never produces a false row boundary.
 *
 * Note on quoting: like `parseCsvText`, this treats a `"` as toggling a
 * quoted region (an escaped `""` pair stays inside it). This matches
 * well-formed RFC 4180 CSV, where quotes only ever appear as whole-field
 * delimiters. A stray, unescaped quote in the middle of an otherwise
 * unquoted field (which is malformed CSV) is an accepted, documented
 * limitation rather than something this scanner tries to detect.
 *
 * A `"` that lands as the very last byte of a chunk is ambiguous on its own
 * -- it might be the second half of an escaped `""` pair whose first half
 * arrives in the same chunk, or it might be an unresolved quote whose
 * partner (another `"` completing an escape, or unrelated data ending the
 * quoted field) only arrives in the *next* chunk. `pendingQuote` carries
 * that ambiguity across the chunk boundary so a 1-byte chunk size still
 * produces exactly the same index as a 1MB chunk size.
 */
export function buildCsvRowIndex(filePath: string, chunkSize = 1024 * 1024): Promise<CsvRowIndex> {
  return new Promise((resolve, reject) => {
    const rowStartOffsets: number[] = [];
    let globalOffset = 0;
    let sawAnyByte = false;
    let inQuotes = false;
    let pendingQuote = false;
    // True when the previous chunk ended with an unresolved lone '\r':  we
    // don't yet know if the next chunk starts with '\n' (a CRLF pair, one
    // terminator) or something else (a lone-CR terminator).
    let pendingCR = false;

    const stream = createReadStream(filePath, { highWaterMark: chunkSize });

    stream.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (!sawAnyByte && buf.length > 0) {
        rowStartOffsets.push(0);
        sawAnyByte = true;
      }

      let i = 0;
      if (pendingQuote && buf.length > 0) {
        pendingQuote = false;
        if (buf[0] === QUOTE_BYTE) {
          // Second half of an escaped "" pair split across chunks: still in quotes.
          i = 1;
        } else {
          // The quote at the end of the previous chunk was a real closing quote.
          inQuotes = false;
          // Fall through and process buf[0] below under inQuotes === false.
        }
      } else if (pendingCR && buf.length > 0) {
        pendingCR = false;
        if (buf[0] === LF_BYTE) {
          // The '\r' from the previous chunk plus this '\n' form one CRLF terminator.
          rowStartOffsets.push(globalOffset + 1);
          i = 1;
        } else {
          // The '\r' from the previous chunk was a lone terminator on its own.
          rowStartOffsets.push(globalOffset);
          // Fall through and process buf[0] below normally.
        }
      }

      for (; i < buf.length; i++) {
        const b = buf[i];

        if (inQuotes) {
          if (b === QUOTE_BYTE) {
            if (i + 1 < buf.length) {
              if (buf[i + 1] === QUOTE_BYTE) {
                i += 1; // skip escaped "" pair, stay inside quotes
              } else {
                inQuotes = false;
              }
            } else {
              // Ambiguous: resolve once the next chunk arrives.
              pendingQuote = true;
            }
          }
          continue;
        }

        if (b === QUOTE_BYTE) {
          inQuotes = true;
          continue;
        }
        if (b === CR_BYTE) {
          if (i + 1 < buf.length) {
            if (buf[i + 1] === LF_BYTE) {
              i += 1;
            }
            rowStartOffsets.push(globalOffset + i + 1);
          } else {
            // Last byte of this chunk: resolve once the next chunk arrives.
            pendingCR = true;
          }
          continue;
        }
        if (b === LF_BYTE) {
          rowStartOffsets.push(globalOffset + i + 1);
          continue;
        }
      }

      globalOffset += buf.length;
    });

    stream.on('end', () => {
      if (rowStartOffsets.length > 0 && rowStartOffsets[rowStartOffsets.length - 1] === globalOffset) {
        rowStartOffsets.pop();
      }
      resolve({ rowStartOffsets, totalBytes: globalOffset });
    });

    stream.on('error', reject);
  });
}

/**
 * Return parsed rows `[startRow, endRowExclusive)` by seeking directly to
 * their byte range and parsing only that slice of the file.
 */
export async function readCsvRows(
  filePath: string,
  index: CsvRowIndex,
  startRow: number,
  endRowExclusive: number
): Promise<string[][]> {
  const total = index.rowStartOffsets.length;
  const clampedEnd = Math.min(endRowExclusive, total);
  if (startRow < 0 || startRow >= clampedEnd) {
    return [];
  }

  const startOffset = index.rowStartOffsets[startRow];
  const endOffset = clampedEnd < total ? index.rowStartOffsets[clampedEnd] : index.totalBytes;

  const buffer = await readByteRange(filePath, startOffset, endOffset - startOffset);
  return parseCsvText(buffer.toString('utf8'));
}
