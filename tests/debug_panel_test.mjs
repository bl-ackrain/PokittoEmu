// Headless browser smoke test for the web debug panel (Serial/EEPROM/SD/CPU).
//
// Usage: node tests/debug_panel_test.mjs
// Build the wasm preset first; this serves web/ over a local HTTP server and
// drives Microsoft Edge through the Chrome DevTools Protocol.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const filePath = path.join(WEB, rel);
  if (!filePath.startsWith(WEB)) {
    res.writeHead(403).end();
    return;
  }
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
const debugPort = 9900 + Math.floor(Math.random() * 80);
const userDataDir = path.join(
  process.env.TEMP || process.env.TMP || '.',
  `pokitto-debug-panel-${Date.now()}`
);
const edge = spawn(edgePath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`,
  '--window-size=1200,900', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
  `${baseUrl}/?debug`,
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
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  }
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(cond, msg) {
  if (!cond) throw new Error('FAIL: ' + msg);
  console.log('ok:', msg);
}

const setInput = async (file, selector) => {
  const doc = await send('DOM.getDocument', { depth: 2 });
  const node = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
  await send('DOM.setFileInputFiles', { files: [file], nodeId: node.nodeId });
};

try {
  await send('Runtime.enable');
  await send('DOM.enable');
  for (let i = 0; i < 100; ++i) {
    try { if (await evalJs(`document.readyState === 'complete' && !!window.pokittoDebug`)) break; }
    catch {}
    await sleep(100);
  }
  assert(await evalJs(`!document.querySelector('#debug-btn').disabled`), 'Debug button enabled');
  await evalJs(`document.querySelector('#debug-btn').click(); true`);
  assert(await evalJs(`!document.querySelector('#debug-panel').hidden`), 'Debug panel opens');

  // Restore the debug harness on failure too.
  const cleanup = () => {
    try { ws.close(); } catch {}
    try { edge.kill(); } catch {}
    try { server.close(); } catch {}
  };

  await setInput(path.join(WEB, 'assets', 'file.bin'), '#file-input');
  await sleep(1200);

  await evalJs(`document.querySelector('[data-tab="eeprom"]').click(); true`);
  await sleep(300);
  assert(await evalJs(`document.querySelectorAll('#debug-eeprom-grid .dbg-row').length === 256`),
    'EEPROM grid has 256 rows');
  await evalJs(`document.querySelector('#debug-eeprom-grid .dbg-byte').click(); true`);
  assert(await evalJs(`!document.querySelector('#debug-eeprom-editor').hidden`),
    'Byte editor opens');
  await evalJs(`(() => { const e = document.querySelector('#debug-eeprom-editor-value'); e.value = '173'; document.querySelector('#debug-eeprom-editor-apply').click(); })()`);
  await sleep(300);
  assert(await evalJs(`pokittoDebug.eeprom()[0] === 173`), 'EEPROM byte edited via core API');
  assert(await evalJs(`document.querySelector('#debug-eeprom-stats').textContent.includes('bytes')`),
    'EEPROM stats updated');

  // The Doomitto archive provides an SD image with a music/ folder.
  const archive = path.join(ROOT, 'tests', 'fixtures', 'debug_sd.zip');
  if (fs.existsSync(archive)) {
    await setInput(archive, '#file-input');
    await sleep(2000);
    await evalJs(`document.querySelector('[data-tab="sd"]').click(); true`);
    await sleep(400);
    assert((await evalJs(`document.querySelector('#debug-sd-list').textContent`)).includes('music'),
      'SD browser lists music folder');
    await evalJs(`document.querySelector('#debug-sd-list [data-sd-name="music"]').click(); true`);
    await sleep(300);
    assert((await evalJs(`document.querySelector('#debug-sd-list').textContent`)).includes('e1m1_8k.raw'),
      'SD browser navigates into music');
  }

  await evalJs(`document.querySelector('[data-tab="cpu"]').click(); true`);
  await sleep(300);
  assert((await evalJs(`document.querySelector('#debug-cpu-state').textContent`)).includes('PC:'),
    'CPU state rendered');
  assert((await evalJs(`document.querySelector('#debug-mem-dump').textContent`)).includes(':'),
    'Memory dump rendered');

  await evalJs(`document.querySelector('[data-tab="serial"]').click(); true`);
  await sleep(200);
  assert((await evalJs(`document.querySelector('#debug-serial-stats').textContent`)).includes('buffered'),
    'Serial stats rendered');

  console.log('DEBUG PANEL TESTS PASSED');
  cleanup();
  setTimeout(() => process.exit(0), 300);
} catch (err) {
  console.error(err);
  try { ws.close(); } catch {}
  try { edge.kill(); } catch {}
  server.close();
  process.exit(1);
}
