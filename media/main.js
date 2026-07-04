// Webview-side script for Big File Viewer.
//
// This is the "virtual scrolling" half of the extension: it never holds
// more than a small window of rows in the DOM. Instead it keeps a tall
// empty spacer sized to the *total* row/line/element count (so the
// scrollbar looks and feels right), and on every scroll it asks the
// extension host for just the currently-visible range (plus a small
// buffer) via postMessage, then renders only what it gets back.
(function () {
  const vscode = acquireVsCodeApi();

  const ROW_HEIGHT = 20; // px, fixed row height keeps the virtual-scroll math simple
  const BUFFER_ROWS = 30; // extra rows rendered above/below the visible window

  const statusEl = document.getElementById('status');
  const viewportEl = document.getElementById('viewport');
  const spacerEl = document.getElementById('spacer');
  const rowsEl = document.getElementById('rows');

  let totalCount = 0;
  let kind = 'log';
  let renderedStart = -1;
  let renderedEnd = -1;
  let requestSeq = 0;

  function setStatus(text) {
    statusEl.textContent = text;
  }

  function requestRange(start, end) {
    requestSeq += 1;
    vscode.postMessage({ type: 'getRows', start, end, seq: requestSeq });
  }

  function visibleRange() {
    const scrollTop = viewportEl.scrollTop;
    const viewportHeight = viewportEl.clientHeight || 400;
    const firstVisible = Math.floor(scrollTop / ROW_HEIGHT);
    const visibleCount = Math.ceil(viewportHeight / ROW_HEIGHT) + 1;
    const start = Math.max(0, firstVisible - BUFFER_ROWS);
    const end = Math.min(totalCount, firstVisible + visibleCount + BUFFER_ROWS);
    return { start, end };
  }

  function maybeFetchVisible() {
    const { start, end } = visibleRange();
    // Only re-fetch if the visible window has moved outside what's already
    // rendered, so a small scroll jitter doesn't spam the extension host.
    if (start < renderedStart || end > renderedEnd || renderedStart === -1) {
      requestRange(start, end);
    }
  }

  function renderRows(start, rows) {
    renderedStart = start;
    renderedEnd = start + rows.length;
    rowsEl.style.transform = `translateY(${start * ROW_HEIGHT}px)`;
    rowsEl.textContent = '';
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < rows.length; i++) {
      const rowIndex = start + i;
      const div = document.createElement('div');
      div.className = 'row';
      div.style.height = `${ROW_HEIGHT}px`;

      const gutter = document.createElement('span');
      gutter.className = 'gutter';
      gutter.textContent = String(rowIndex);
      div.appendChild(gutter);

      const content = document.createElement('span');
      content.className = 'content';
      content.textContent = rows[i].join(kind === 'csv' ? '  |  ' : '');
      div.appendChild(content);

      fragment.appendChild(div);
    }
    rowsEl.appendChild(fragment);
  }

  window.addEventListener('message', (event) => {
    const message = event.data;
    switch (message.type) {
      case 'init': {
        totalCount = message.totalCount;
        kind = message.kind;
        spacerEl.style.height = `${totalCount * ROW_HEIGHT}px`;
        const label = kind === 'json' ? 'elements' : 'rows';
        setStatus(`${message.fileName} — ${totalCount.toLocaleString()} ${label} (read-only, virtualized)`);
        maybeFetchVisible();
        break;
      }
      case 'rows': {
        renderRows(message.start, message.rows);
        break;
      }
      case 'error': {
        setStatus(`Error: ${message.message}`);
        break;
      }
    }
  });

  viewportEl.addEventListener('scroll', () => {
    window.requestAnimationFrame(maybeFetchVisible);
  });

  window.addEventListener('resize', () => {
    maybeFetchVisible();
  });

  vscode.postMessage({ type: 'ready' });
})();
