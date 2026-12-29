// Headless GDB remote-protocol test for the native frontend (Node.js only).
//
// Usage: node tests/gdb_protocol_test.mjs
// Build a native preset first; this spawns PokittoEmu with -G <port> and acts
// as a GDB client speaking the remote serial protocol directly.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROM = path.join(ROOT, 'assets', 'file.bin');

function findEmulator() {
  if (process.env.POKITTO_EMU) return process.env.POKITTO_EMU;
  const candidates = [
    path.join(ROOT, 'build', 'windows-x64', 'PokittoEmu.exe'),
    path.join(ROOT, 'build', 'windows-x64-static', 'PokittoEmu.exe'),
    path.join(ROOT, 'build', 'linux-x64', 'PokittoEmu'),
    path.join(ROOT, 'build', 'macos', 'PokittoEmu'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

function assert(cond, message) {
  if (!cond) throw new Error('FAIL: ' + message);
  console.log('ok:', message);
}

function checksum(payload) {
  return payload.split('').reduce((sum, c) => (sum + c.charCodeAt(0)) & 0xff, 0);
}

function frame(payload, badChecksum = false) {
  let escaped = '';
  let sum = 0;
  for (const c of payload) {
    if (c === '$' || c === '#' || c === '}') {
      escaped += '}' + String.fromCharCode(c.charCodeAt(0) ^ 0x20);
      sum = (sum + '}'.charCodeAt(0) + (c.charCodeAt(0) ^ 0x20)) & 0xff;
    } else {
      escaped += c;
      sum = (sum + c.charCodeAt(0)) & 0xff;
    }
  }
  const cs = (sum + (badChecksum ? 1 : 0)) & 0xff;
  return `$${escaped}#${cs.toString(16).padStart(2, '0')}`;
}

class GdbClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.queue = [];
    this.waiters = [];
    this.noAck = false;
    socket.on('data', (chunk) => this.onData(chunk.toString('latin1')));
  }

  onData(text) {
    this.buffer += text;
    while (this.buffer.length) {
      const ch = this.buffer[0];
      if (ch === '+' || ch === '-' || ch === '/') {
        this.buffer = this.buffer.slice(1);
        if (ch === '-') this.queue.unshift('NAK');
        continue;
      }
      if (ch !== '$') {
        this.buffer = this.buffer.slice(1);
        continue;
      }
      const hash = this.buffer.indexOf('#');
      if (hash < 0 || this.buffer.length < hash + 3) return;
      const wire = this.buffer.slice(1, hash);
      let payload = '';
      for (let i = 0; i < wire.length; ++i) {
        if (wire[i] === '}') {
          payload += String.fromCharCode(wire[++i].charCodeAt(0) ^ 0x20);
        } else {
          payload += wire[i];
        }
      }
      this.buffer = this.buffer.slice(hash + 3);
      if (!this.noAck) this.socket.write('+');
      const waiter = this.waiters.shift();
      if (waiter) waiter(payload);
      else this.queue.push(payload);
    }
  }

  sendRaw(text) {
    this.socket.write(text);
  }

  request(payload) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for reply to ${payload.slice(0, 40)}`)), 5000);
      this.waiters.push((value) => {
        clearTimeout(timer);
        resolve(value);
      });
      this.sendRaw(frame(payload));
    });
  }

  // Wait for an unsolicited stop reply (T05thread:1;) after continue/step.
  waitForStop(timeout = 5000) {
    const isStop = (p) => /^T0[25]/.test(p);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout waiting for stop reply; queue=' + JSON.stringify(this.queue))), timeout);
      const check = () => {
        const idx = this.queue.findIndex(isStop);
        if (idx >= 0) {
          clearTimeout(timer);
          resolve(this.queue.splice(idx, 1)[0]);
        } else {
          this.waiters.push((payload) => {
            clearTimeout(timer);
            if (isStop(payload)) resolve(payload);
            else reject(new Error('Unexpected reply while waiting for stop: ' + payload));
          });
        }
      };
      // Drain any reply already queued (e.g. stray ACK marker).
      this.queue = this.queue.filter((p) => p !== 'NAK');
      check();
    });
  }

  close() {
    this.socket.destroy();
  }
}

const exe = findEmulator();
if (!exe) {
  console.error('Could not find a native PokittoEmu build; build windows-x64 or linux-x64 first.');
  process.exit(2);
}

const port = 12340 + Math.floor(Math.random() * 500);
const msysBin = process.env.POKITTO_MSYS2_BIN || 'H:\\tools\\msys2\\ucrt64\\bin';
const env = { ...process.env };
if (fs.existsSync(msysBin))
  env.PATH = msysBin + path.delimiter + (env.PATH || env.Path || '');
const emu = spawn(exe, ['-G', String(port), ROM], { stdio: ['ignore', 'pipe', 'pipe'], env });
let emuLog = '';
emu.stdout.on('data', (d) => { emuLog += d.toString(); });
emu.stderr.on('data', (d) => { emuLog += d.toString(); });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let client = null;

async function connect() {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const socket = await new Promise((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1');
        s.once('connect', () => resolve(s));
        s.once('error', reject);
      });
      return new GdbClient(socket);
    } catch {
      await wait(100);
    }
  }
  throw new Error('Could not connect to GDB server: ' + emuLog);
}

try {
  client = await connect();
  assert(true, 'GDB server accepts a connection');

  // Verify checksum handling via NAK and retry.
  client.sendRaw(frame('?', true));
  await wait(150);
  assert(client.queue.includes('NAK'), 'Bad checksum gets NAK');
  client.queue = [];
  client.sendRaw(frame('?'));
  await wait(150);
  assert(client.queue.includes('S05'), 'Correct checksum after NAK returns S05');
  client.queue = [];

  const supported = await client.request('qSupported');
  assert(supported.includes('PacketSize=3fff') && supported.includes('vContSupported+') &&
    supported.includes('swbreak+;hwbreak+') &&
    supported.includes('qXfer:features:read+'), 'qSupported advertises modern features');
  assert((await client.request('qC')) === 'QC1', 'qC returns thread 1');
  assert((await client.request('qfThreadInfo')) === 'm1', 'qfThreadInfo returns thread 1');
  assert((await client.request('qAttached')) === '1', 'qAttached returns 1');
  assert((await client.request('Hc1')) === 'OK', 'Hc1 accepted');

  const xml = await client.request('qXfer:features:read:target.xml:0,1000');
  assert(xml.startsWith('l<?xml') && xml.includes('<architecture>armv6s-m</architecture>') &&
    xml.includes('name="cpsr"'), 'target.xml describes Cortex-M0+ registers');
  const memMap = await client.request('qXfer:memory-map:read:0,1000');
  assert(memMap.includes('<memory-map>') && memMap.includes('start="0x10000000"'),
    'memory-map XML reported');

  const regs = await client.request('g');
  assert(regs.length === 17 * 8, 'g returns 17 registers (136 hex chars)');
  assert((await client.request('p0')).length === 8, 'p0 returns a 32-bit register');
  assert((await client.request('p19')).length === 8, 'p19 (legacy CPSR) accepted');
  assert((await client.request('p9999')) === 'E01', 'out-of-range p rejected');

  // P register write: r0 = 0xcdfe1234 (little-endian wire order).
  assert((await client.request('P0=3412fecd')) === 'OK', 'P0 accepted');
  assert((await client.request('p0')) === '3412fecd', 'P0 value read back');

  // Memory read matches the ROM bytes.
  const romBytes = fs.readFileSync(ROM);
  const expectedHex = [...romBytes.subarray(0, 16)]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  assert((await client.request('m0,10')) === expectedHex, 'm0,10 matches ROM reset vector');
  assert((await client.request('m0,9000')) === 'E01', 'oversized m read rejected');
  assert((await client.request('mfffffff0,16')) === 'E01', 'out-of-range m read rejected');

  // Memory write regression: every byte written sequentially (old stub skipped
  // every second byte outside flash due to a double-increment bug).
  assert((await client.request('M10000000,4:11223344')) === 'OK', 'M10000000 accepted');
  assert((await client.request('m10000000,4')) === '11223344',
    'M wrote all SRAM bytes without skipping');

  // Breakpoint insert/hit/step-over/remove.
  assert((await client.request('Z0,100,2')) === 'OK', 'Z0 breakpoint inserted');
  // Check swbreak stop reason too by temporarily removing Z1 and using Z0.
  assert((await client.request('z1,100,4')) === 'OK', 'z1 breakpoint removed');
  assert((await client.request('P0F=fe000000')) === 'OK', 'PC set to 0xfe');
  client.sendRaw(frame('c'));
  const bpStop = await client.waitForStop();
  assert(bpStop.startsWith('T05thread:1;') && bpStop.includes('swbreak:;'),
    'Z0 breakpoint hit reports T05thread:1;swbreak:;');
  // p returns target-endian bytes: 0x100 -> "00010000" on little-endian ARM.
  assert((await client.request('pF')) === '00010000', 'PC stopped at breakpoint 0x100');
  client.sendRaw(frame('s'));
  assert((await client.waitForStop()).startsWith('T05'), 'single step reports stop');
  assert((await client.request('pF')) !== '00010000', 'stepped off the breakpoint');
  assert((await client.request('z0,100,2')) === 'OK', 'z0 breakpoint removed');
  await wait(100);
  client.queue = [];

  // vCont and Ctrl-C interrupt.
  client.sendRaw(frame('vCont;c'));
  await wait(300);
  // Executing from 0x102 in the demo ROM can hit an MMU read-only-write trap
  // before we interrupt; discard that unrelated stop reply.
  client.queue = client.queue.filter((p) => !/^T0[25]/.test(p));
  client.sendRaw(String.fromCharCode(3));
  const intStop = await client.waitForStop();
  if (!intStop.startsWith('T02')) console.log('interrupt stop was:', intStop);
  assert(intStop.startsWith('T02'),
    'Ctrl-C interrupts vCont;c with SIGINT (T02), not SIGTRAP');

  // NoAck mode + detach + disconnect leaves game running.
  await wait(100);
  client.queue = [];
  assert((await client.request('QStartNoAckMode')) === 'OK', 'QStartNoAckMode accepted');
  client.noAck = true;
  assert((await client.request('D')) === 'OK', 'D detaches');
  client.close();
  client = null;
  await wait(400);
  assert(!emu.killed && emu.exitCode === null, 'disconnect after detach leaves game running');

  console.log('GDB PROTOCOL TESTS PASSED');
} catch (err) {
  console.error(err);
  console.error('emulator output:', emuLog.slice(-1000));
  process.exitCode = 1;
} finally {
  if (client) client.close();
  if (!emu.killed) emu.kill();
}
