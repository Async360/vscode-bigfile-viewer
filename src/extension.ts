/**
 * VS Code wiring for Big File Viewer.
 *
 * This file is intentionally a thin layer over the pure, unit-tested logic
 * in fileIndex.ts / csvRows.ts / jsonElements.ts. It has three jobs:
 *
 *   1. Register a CustomReadonlyEditorProvider for *.json / *.csv / *.log /
 *      *.txt (registered at "option" priority, so it never takes over the
 *      default text editor -- users opt in via "Reopen Editor With... ->
 *      Big File Viewer", or the `Big File Viewer: Open Large File...`
 *      command).
 *   2. On open, build the right kind of index (line / CSV row / JSON
 *      element) for the file, without reading the whole file into memory.
 *   3. Run a small webview that virtual-scrolls over that index: it asks
 *      the extension host for "rows N..M" via postMessage and renders only
 *      those, never holding the whole file's rows in the DOM.
 *
 * We chose a CustomReadonlyEditorProvider over a bare "open a webview
 * panel" command because it gets us for free: an entry in
 * "Reopen Editor With...", correct handling of the readonly/dirty state,
 * and VS Code managing the editor's lifecycle (tab, close, revive) the same
 * way it does for any other editor. The tradeoff is a slightly more
 * involved registration API than a plain command + webview panel would
 * need; given the payoff, it was worth it here.
 *
 * Because this file imports `vscode`, it cannot run under plain
 * `node --test` -- see the README for why that's an intentional scope
 * tradeoff (thin wiring layer, exercised manually / via the Extension
 * Development Host, not via automated integration tests).
 */

import * as vscode from 'vscode';
import * as path from 'node:path';
import { buildLineIndex, readLines, LineIndex } from './fileIndex';
import { buildCsvRowIndex, readCsvRows, CsvRowIndex } from './csvRows';
import { buildJsonArrayIndex, readJsonElements, JsonArrayIndex } from './jsonElements';

type FileKind = 'json' | 'csv' | 'log';

function detectKind(uri: vscode.Uri): FileKind {
  const ext = path.extname(uri.fsPath).toLowerCase();
  if (ext === '.json') {
    return 'json';
  }
  if (ext === '.csv') {
    return 'csv';
  }
  return 'log';
}

interface RowsMessage {
  type: 'rows';
  start: number;
  rows: string[][];
}

interface InitMessage {
  type: 'init';
  kind: FileKind;
  totalCount: number;
  fileName: string;
  columns: string[] | null;
}

interface ErrorMessage {
  type: 'error';
  message: string;
}

type HostMessage = InitMessage | RowsMessage | ErrorMessage;

interface GetRowsRequest {
  type: 'getRows';
  start: number;
  end: number;
}

class BigFileDocument implements vscode.CustomDocument {
  constructor(
    public readonly uri: vscode.Uri,
    public readonly kind: FileKind,
    public readonly index: LineIndex | CsvRowIndex | JsonArrayIndex
  ) {}

  dispose(): void {
    // No open handles or listeners are held onto the file between requests
    // (each read opens and closes its own file handle), so there is nothing
    // to release here.
  }
}

function totalCount(document: BigFileDocument): number {
  switch (document.kind) {
    case 'json':
      return (document.index as JsonArrayIndex).elements.length;
    case 'csv':
      return (document.index as CsvRowIndex).rowStartOffsets.length;
    case 'log':
      return (document.index as LineIndex).lineStartOffsets.length;
  }
}

async function fetchRows(document: BigFileDocument, start: number, end: number): Promise<string[][]> {
  const filePath = document.uri.fsPath;
  switch (document.kind) {
    case 'json': {
      const values = await readJsonElements(filePath, document.index as JsonArrayIndex, start, end);
      return values.map((value) => [JSON.stringify(value)]);
    }
    case 'csv':
      return readCsvRows(filePath, document.index as CsvRowIndex, start, end);
    case 'log': {
      const lines = await readLines(filePath, document.index as LineIndex, start, end);
      return lines.map((line) => [line]);
    }
  }
}

export class BigFileEditorProvider implements vscode.CustomReadonlyEditorProvider<BigFileDocument> {
  public static readonly viewType = 'bigfileViewer.editor';

  constructor(private readonly context: vscode.ExtensionContext) {}

  async openCustomDocument(
    uri: vscode.Uri,
    _openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken
  ): Promise<BigFileDocument> {
    const kind = detectKind(uri);
    const filePath = uri.fsPath;

    let index: LineIndex | CsvRowIndex | JsonArrayIndex;
    if (kind === 'json') {
      index = await buildJsonArrayIndex(filePath);
    } else if (kind === 'csv') {
      index = await buildCsvRowIndex(filePath);
    } else {
      index = await buildLineIndex(filePath);
    }

    return new BigFileDocument(uri, kind, index);
  }

  async resolveCustomEditor(
    document: BigFileDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Promise<void> {
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };
    webviewPanel.webview.html = this.getHtml(webviewPanel.webview);

    const postInit = () => {
      const message: InitMessage = {
        type: 'init',
        kind: document.kind,
        totalCount: totalCount(document),
        fileName: path.basename(document.uri.fsPath),
        columns: null,
      };
      webviewPanel.webview.postMessage(message);
    };

    webviewPanel.webview.onDidReceiveMessage(async (message: GetRowsRequest) => {
      if (message.type !== 'getRows') {
        return;
      }
      try {
        const rows = await fetchRows(document, message.start, message.end);
        const response: RowsMessage = { type: 'rows', start: message.start, rows };
        webviewPanel.webview.postMessage(response);
      } catch (err) {
        const response: ErrorMessage = {
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
        };
        webviewPanel.webview.postMessage(response);
      }
    });

    // The webview sends its own "ready" postMessage once its script has
    // attached a listener; until then, an init message sent immediately
    // could arrive before anyone is listening. We simply resend on ready.
    webviewPanel.webview.onDidReceiveMessage((message: { type: string }) => {
      if (message.type === 'ready') {
        postInit();
      }
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'main.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'main.css'));
    const nonce = getNonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Big File Viewer</title>
</head>
<body>
  <div id="status" class="status"></div>
  <div id="viewport" class="viewport">
    <div id="spacer" class="spacer"></div>
    <div id="rows" class="rows"></div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(BigFileEditorProvider.viewType, new BigFileEditorProvider(context), {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('bigfileViewer.openFile', async () => {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        openLabel: 'Open in Big File Viewer',
        filters: {
          'Supported files': ['json', 'csv', 'log', 'txt'],
          'All files': ['*'],
        },
      });
      if (!picked || picked.length === 0) {
        return;
      }
      await vscode.commands.executeCommand('vscode.openWith', picked[0], BigFileEditorProvider.viewType);
    })
  );
}

export function deactivate(): void {
  // Nothing to tear down: every read opens and closes its own file handle,
  // and the webview / document lifecycle is managed by VS Code itself.
}
