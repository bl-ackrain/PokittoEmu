// Smoke test with a real arm-none-eabi-gdb against the native GDB stub.
//
// Usage: node tests/gdb_smoke.mjs
// Build a native preset first. Set POKITTO_GDB to use a specific gdb binary.
// Skips with exit code 0 if gdb is not installed.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROM = path.join(ROOT, 'assets', 'file.bin');
const TEMP = process.env.TEMP || process.env.TMP || ROOT;

function findEmulator() {
  if (process.env.POKITTO_EMU) return process.env.POKITTO_EMU;
  return [
    path.join(ROOT, 'build', 'windows-x64', 'PokittoEmu.exe'),
    path.join(ROOT, 'build', 'windows-x64-static', 'PokittoEmu.exe'),
    path.join(ROOT, 'build', 'linux-x64', 'PokittoEmu'),
    path.join(ROOT, 'build', 'macos', 'PokittoEmu'),
  ].find((p) => fs.existsSync(p));
}

function findGdb() {
  if (process.env.POKITTO_GDB && fs.existsSync(process.env.POKITTO_GDB))
    return process.env.POKITTO_GDB;
  const candidates = [
    'H:\\tools\\arm-eabi\\bin\\arm-none-eabi-gdb.exe',
    'H:\\Electronics\\Sofwares\\femtoIDE\\windows\\arm\\bin\\arm-none-eabi-gdb.exe',
    '/usr/bin/arm-none-eabi-gdb',
  ].filter((p) => fs.existsSync(p));
  if (candidates.length) return candidates[0];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const name = process.platform === 'win32' ? 'arm-none-eabi-gdb.exe' : 'arm-none-eabi-gdb';
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

function assert(cond, message) {
  if (!cond) throw new Error('FAIL: ' + message);
  console.log('ok:', message);
}

const exe = findEmulator();
if (!exe) {
  console.error('Could not find a native PokittoEmu build; build windows-x64 or linux-x64 first.');
  process.exit(2);
}
const gdb = findGdb();
if (!gdb) {
  console.log('SKIP: arm-none-eabi-gdb not found (set POKITTO_GDB to its path).');
  process.exit(0);
}
console.log('using gdb:', gdb);

const port = 12900 + Math.floor(Math.random() * 500);
const msysBin = process.env.POKITTO_MSYS2_BIN || 'H:\\tools\\msys2\\ucrt64\\bin';
const env = { ...process.env };
if (fs.existsSync(msysBin))
  env.PATH = msysBin + path.delimiter + (env.PATH || env.Path || '');
const emu = spawn(exe, ['-G', String(port), ROM], { stdio: ['ignore', 'pipe', 'pipe'], env });
let emuLog = '';
emu.stdout.on('data', (d) => { emuLog += d.toString(); });
emu.stderr.on('data', (d) => { emuLog += d.toString(); });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const cmdFile = path.join(TEMP, `pokitto-gdb-${Date.now()}.gdb`);

async function waitForPort() {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    if (ok) return;
    await wait(100);
  }
  throw new Error('GDB server did not accept connections: ' + emuLog);
}

function runGdb(commands, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    fs.writeFileSync(cmdFile, commands.join('\n') + '\n');
    const child = spawn(gdb, ['-q', '-batch', '-x', cmdFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d.toString(); });
    child.stderr.on('data', (d) => { output += d.toString(); });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('arm-none-eabi-gdb timed out:\n' + output.slice(-2000)));
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

try {
  await waitForPort();
  const { code, output } = await runGdb([
    'set pagination off',
    'set confirm off',
    'set remotetimeout 5',
    `target extended-remote 127.0.0.1:${port}`,
    'info registers',
    'x/16xb 0x0',
    'tbreak *0x100',
    'set $pc = 0xfe',
    'continue',
    'info registers pc',
    'stepi',
    'detach',
    'quit',
  ]);
  if (code !== 0) console.log('gdb output:\n' + output.slice(-3000));
  assert(code === 0, 'arm-none-eabi-gdb exited cleanly');
  assert(output.includes('r0'), 'gdb read CPU registers');
  assert(/0x0:\s+0x00\s+0x80\s+0x00\s+0x10/.test(output), 'gdb read flash memory at 0x0');
  assert(/Temporary breakpoint 1, 0x00000100/.test(output),
    'gdb hit the Z1 hardware breakpoint at 0x100 (hwbreak stop reason)');
  assert(!/Remote failure|Protocol error|Timeout/.test(output), 'no GDB protocol errors');
  console.log('GDB SMOKE TEST PASSED');
} catch (err) {
  console.error(err);
  console.error('emulator output:', emuLog.slice(-1000));
  process.exitCode = 1;
} finally {
  try { fs.unlinkSync(cmdFile); } catch {}
  if (!emu.killed) emu.kill();
}
