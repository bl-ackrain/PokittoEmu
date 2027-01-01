// Headless browser smoke test for web-compact/ (served from the repo root).
//
// Usage: node tests/compact_test.mjs
// Build the wasm preset first; compact mode imports shared modules from ../web/.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const filePath = path.join(ROOT, rel);
  if (!filePath.startsWith(ROOT)) return res.writeHead(403).end();
  fs.readFile(filePath, (err, data) => {
    if (err) return res.writeHead(404).end('not found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    }).end(data);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const edgePath = process.env.POKITTO_EDGE ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const debugPort = 9960 + Math.floor(Math.random() * 30);
const userDataDir = path.join(
  process.env.TEMP || process.env.TMP || '.',
  `pokitto-compact-${Date.now()}`
);
const edge = spawn(edgePath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`,
  '--window-size=900,900', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
  `${baseUrl}/web-compact/`,
], { stdio: ['ignore', 'ignore', 'ignore'] });

async function waitForTarget() {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
      const page = list.find((t) => t.type === 'page' && t.url.startsWith(baseUrl));
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Could not connect to headless Edge');
}

const ws = new WebSocket(await waitForTarget());
await new Promise((r, j) => {
  ws.addEventListener('open', r, { once: true });
  ws.addEventListener('error', j, { once: true });
});
let nextId = 1;
const pending = new Map();
const consoleErrors = [];
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    consoleErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    consoleErrors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(cond, msg) {
  if (!cond) throw new Error('FAIL: ' + msg);
  console.log('ok:', msg);
}

try {
  await send('Runtime.enable');
  await send('DOM.enable');
  for (let i = 0; i < 100; ++i) {
    try {
      if (await evalJs(`document.readyState === 'complete' && document.querySelector('#overlay-title')?.textContent === 'Load a ROM to start'`))
        break;
    } catch {}
    await sleep(100);
  }

  assert(await evalJs(`Array.from(document.querySelectorAll('.compact-controls button')).map(b => b.id).join(',') === 'pause-btn,reset-btn,mute-btn,fullscreen-btn'`),
    'compact has exactly Pause/Reset/Mute/Fullscreen under the screen');
  assert(await evalJs(`document.querySelectorAll('#touch-controls [data-button]').length === 8`),
    '8 tactile touch buttons present');

  const doc = await send('DOM.getDocument', { depth: 2 });
  const node = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
  await send('DOM.setFileInputFiles', {
    files: [path.join(ROOT, 'assets', 'file.bin')],
    nodeId: node.nodeId,
  });
  await sleep(1500);
  assert(await evalJs(`document.querySelector('#screen-overlay').hidden`), 'overlay hidden after ROM load');
  assert(await evalJs(`!document.querySelector('#pause-btn').disabled && !document.querySelector('#reset-btn').disabled`),
    'pause/reset enabled');

  const pixels = await evalJs(`(() => {
    const c = document.querySelector('#screen');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] || d[i+1] || d[i+2]) n++;
    return n;
  })()`);
  assert(pixels > 0, `framebuffer rendered (${pixels} non-black pixels)`);

  await evalJs(`document.querySelector('#pause-btn').click(); true`);
  await sleep(100);
  assert(await evalJs(`!document.querySelector('#pause-badge').hidden`), 'pause shows badge');
  await evalJs(`document.querySelector('#pause-btn').click(); true`);
  await evalJs(`document.querySelector('#reset-btn').click(); true`);
  await sleep(100);
  assert(await evalJs(`document.querySelector('#pause-badge').hidden`), 'reset resumes');

  const touchActive = await evalJs(`(() => {
    const b = document.querySelector('[data-button="A"]');
    b.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, bubbles: true, isPrimary: true }));
    return b.classList.contains('active');
  })()`);
  assert(touchActive, 'touch A button maps to input');
  await evalJs(`document.querySelector('[data-button="A"]').dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, bubbles: true, isPrimary: true })); true`);

  assert(consoleErrors.length === 0, 'no console errors: ' + consoleErrors.join(' | '));
  console.log('COMPACT MODE TESTS PASSED');
  ws.close();
  edge.kill();
  server.close();
  setTimeout(() => process.exit(0), 300);
} catch (err) {
  console.error(err);
  ws.close();
  edge.kill();
  server.close();
  process.exit(1);
}
