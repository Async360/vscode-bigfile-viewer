# Big File Viewer

A read-only, chunked/virtualized viewer for large JSON, CSV, and log files
inside VS Code — for the files that make VS Code's default text editor
hang or become unresponsive.

## The problem

VS Code's default text buffer and syntax highlighting are built around
tokenizing and holding the whole document in memory. That works great for
source files, but it is well-known, reproducible behavior that very large
files — a 100MB+ JSON export, a multi-gigabyte CSV dump, a long-running
service log — can make the editor slow to open, laggy while scrolling, or
outright unresponsive. There's no way around this from inside the default
editor: opening the file *is* the expensive part.

This extension sidesteps the problem instead of trying to make the default
editor faster: it never loads the whole file into memory or into the DOM.
It builds a small byte-offset index in a single streaming pass, then only
ever reads and renders the handful of rows/lines currently visible on
screen.

## Architecture

### Two layers, on purpose

The implementation is split into pure, `vscode`-free logic (`src/fileIndex.ts`,
`src/csvRows.ts`, `src/jsonElements.ts`) and a thin VS Code wiring layer
(`src/extension.ts`). The pure modules only use Node's `fs`; they're
unit-tested with plain `node --test` and no VS Code host is involved. The
wiring layer is intentionally kept thin and is not covered by automated
integration tests — see "Scope tradeoffs" below.

### Custom editor vs. a webview-panel command

VS Code offers two ways to build something like this: a plain command that
opens a `WebviewPanel`, or a `CustomReadonlyEditorProvider` registered
against file patterns. This extension uses the latter (`bigfileViewer.editor`,
registered at `"priority": "option"`), because it gets several things for
free that a bare command doesn't:

- The file shows up under **"Reopen Editor With…" → Big File Viewer**,
  discoverable the same way any other custom editor is.
- VS Code manages the editor's tab/lifecycle/revive behavior consistently
  with other editors.
- Readonly semantics come from the `CustomReadonlyEditorProvider` contract
  itself, rather than something the extension has to enforce by hand.

The `Big File Viewer: Open Large File…` command is also provided as a second
entry point (a file picker that opens the chosen file with this editor) for
files that don't happen to have a registered extension.

Because `"priority": "option"` is used, this extension never takes over your
default `.json`/`.csv`/`.log`/`.txt` editor — it's strictly opt-in per file,
via "Reopen Editor With…" or the command above.

### The index-then-seek approach

1. **Index once, in fixed-size byte chunks.** `fileIndex.ts`, `csvRows.ts`,
   and `jsonElements.ts` each expose a `build*Index` function that opens the
   file with `fs.createReadStream(path, { highWaterMark: chunkSize })`
   (default 1MB) and does a single forward pass, never holding more than one
   chunk in memory. Each one produces a small array of byte offsets:
   - `fileIndex.ts` → the byte offset where every line starts (for `.log`/
     `.txt`, and used internally for plain line-oriented files).
   - `csvRows.ts` → the byte offset where every CSV **row** starts — not
     just every newline. It tracks whether it's currently inside a quoted
     field (and the escaped-`""`-pair sub-state) so a newline embedded in a
     quoted field is never mistaken for a row boundary. This state is
     carried correctly across chunk boundaries: the test suite forces chunk
     sizes as small as a single byte across an escaped-quote pair and a
     CRLF pair to prove this.
   - `jsonElements.ts` → the byte offset range of every **top-level array
     element**, by tracking brace/bracket nesting depth and string/escape
     state (again carried correctly across chunk boundaries) — without ever
     parsing the document.
2. **Seek and read only what's asked for.** Given that index, `readLines`,
   `readCsvRows`, and `readJsonElements` compute the exact byte range that
   covers the requested rows/lines/elements, read *only* that range via a
   single `fs` file-handle read, and parse just that slice.
3. **Virtual scroll in the webview.** `media/main.js` renders a tall,
   empty spacer element sized to the total row/line/element count (so the
   scrollbar behaves correctly), and on scroll asks the extension host —
   via `postMessage({ type: 'getRows', start, end })` — for only the
   visible range plus a small buffer. The extension host answers with
   `{ type: 'rows', start, rows }`, and the webview renders just those rows,
   absolutely positioned with a CSS `transform: translateY(...)`. The full
   file's rows are never held in the DOM at once.

### Known, intentional scope tradeoffs

- **Read-only.** This is a viewer, not an editor. There is no write path.
- **JSON support is scoped to the "huge top-level array of objects" shape**
  (`[{...}, {...}, ...]`). `jsonElements.ts` is a top-level-element boundary
  scanner, not a general streaming JSON parser — it does not index arbitrary
  deeply-nested documents whose root is an object rather than an array.
  That scope is what makes a single streaming, constant-memory pass
  possible in the first place.
- **CSV quoting assumes well-formed RFC 4180 input.** A quoted field may
  contain commas, embedded newlines, and `""`-escaped quotes, all handled
  correctly (including across chunk boundaries). A stray, unescaped quote
  in the middle of an otherwise-unquoted field — which is itself malformed
  CSV — is treated leniently rather than validated; see the comments in
  `src/csvRows.ts` for the exact, documented behavior.
- **No live-reload.** The index is built once when the file is opened. If
  the file changes on disk afterwards, the viewer will not notice; close
  and reopen it to re-index.
- **The VS Code wiring layer (`src/extension.ts`) has no automated
  integration tests.** All of the interesting, correctness-sensitive logic
  (the index builders, the byte-range readers, the CSV row splitter, the
  JSON element scanner) lives in pure `fs`-only modules with real
  `node --test` coverage, including the tricky edge cases (quoted commas,
  embedded newlines, escaped quotes, chunk-boundary splits, nested
  objects/arrays, string values containing literal braces/brackets). The
  `vscode` API wiring on top of that is a thin, mostly declarative layer
  (register the provider, wire up postMessage) that's exercised manually via
  the Extension Development Host rather than with automated integration
  tests — a deliberate scope tradeoff given how much of the real complexity
  lives in the tested layer underneath it.

## Installing

**This extension is not published on the VS Code Marketplace.** There is no
publisher account behind it (yet) — the deliverable is a `.vsix` package,
built by CI and attached to each GitHub Release.

To install it:

1. Go to the [Releases page](https://github.com/Async360/vscode-bigfile-viewer/releases)
   of this repository and download the `.vsix` file from the latest release
   (e.g. `bigfile-viewer.vsix`).
2. In VS Code, open the Command Palette (`Cmd/Ctrl+Shift+P`) and run
   **"Extensions: Install from VSIX..."**.
3. Select the downloaded `.vsix` file.
4. Reload VS Code if prompted.

To use it: open a large `.json`/`.csv`/`.log`/`.txt` file, then either run
**"Big File Viewer: Open Large File..."** from the Command Palette, or
right-click the editor tab and choose **"Reopen Editor With..." → "Big File
Viewer"**.

## Development

```bash
npm install
npm run compile   # typecheck + build to out/
npm test          # node --test against the compiled unit tests
npm run watch     # incremental compile while developing
npm run package   # build a .vsix locally via @vscode/vsce
```

To try the extension itself, open this folder in VS Code and press `F5` to
launch an Extension Development Host with it loaded.

### Tests

Tests live in `test/*.test.ts`, written in TypeScript and compiled by `tsc`
alongside the source (see `npm run compile`), then run against the compiled
output with Node's built-in test runner: `node --test out/test/*.test.js`.
This avoids adding a separate test-runner dependency (Jest/Mocha/etc.) and
keeps the same `tsconfig.json` in effect for both source and tests.

Coverage includes, among others:

- `fileIndex`: correct line-start offsets on a multi-line fixture, a file
  with no trailing newline, an empty file, and a file that's a single
  newline; identical results across wildly different chunk sizes.
- `csvRows`: a quoted field containing a comma, a quoted field containing an
  embedded newline, doubled-quote (`""`) escaping, chunk boundaries that
  split an escaped-quote pair or a CRLF terminator (from 1-byte chunks up),
  and an empty file.
- `jsonElements`: a hand-built fixture with nested objects/arrays inside
  elements and a string value containing escaped quotes plus literal
  braces/brackets, proving byte ranges are found correctly despite all of
  that; identical results across chunk sizes that split mid-string and
  mid-escape.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Async360.
