#!/usr/bin/env node
/*
 * Answers the DSH operation-gate prompt on the device.
 *
 * HyperOS 3 does not render the gate notification's action buttons in the
 * shade or heads-up — only the long-press menu exposes them. This helper opens
 * the shade, long-presses the "DSH 请求…" card and taps the chosen action.
 *
 * Env:
 *   M5_SERIAL   adb serial (required)
 *   TIMEOUT_MS  how long to keep looking (default 90000)
 *   ANSWER      always | allow | deny (default always — "本次都允许")
 *
 * Usage: node assembly/gate-answer.mjs
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';

const SERIAL = process.env.M5_SERIAL;
if (!SERIAL) {
  console.error('M5_SERIAL is required');
  process.exit(2);
}
const ANSWER = process.env.ANSWER ?? 'always';
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 90_000);
const ADB = process.env.ADB
  ?? join(process.env.ANDROID_HOME ?? 'C:\\Android\\Sdk', 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');

const LABELS = ANSWER === 'deny'
  ? ['拒绝']
  : ANSWER === 'allow'
    ? ['开启并允许', '开启', '允许']
    : ['开启且本次都允许', '本次都允许', '开启并允许', '开启', '允许'];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function adb(args) {
  return new Promise((resolve, reject) => {
    execFile(ADB, ['-s', SERIAL, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 }, (err, stdout) => {
      if (err) reject(err); else resolve(String(stdout).replace(/\r/g, ''));
    });
  });
}

async function dumpUi() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await adb(['shell', 'uiautomator', 'dump', '/sdcard/gate-ui.xml']);
      return await adb(['exec-out', 'cat', '/sdcard/gate-ui.xml']);
    } catch {
      await sleep(500);
    }
  }
  return '';
}

function center(xml, text) {
  const m = xml.match(new RegExp(`<node [^>]*text="${text}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`));
  if (!m) return null;
  const [, x1, y1, x2, y2] = m.map(Number);
  return [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)];
}

/**
 * Cheap liveness check before touching the screen: poll the app's own status
 * endpoint for gatePending (DeviceGate.pending.size) — exact and timing-stable,
 * unlike dumpsys text whose sections move on HyperOS. Bridge unreachable (-1)
 * falls back to the dumpsys scan.
 */
const BRIDGE_PORT = process.env.M5_PORT ?? '18081';
const TOKEN_CACHE = { value: '', at: 0 };
async function bridgeToken() {
  if (TOKEN_CACHE.value && Date.now() - TOKEN_CACHE.at < 60_000) return TOKEN_CACHE.value;
  const value = (await adb(['shell', 'run-as', PKG, 'cat', 'files/bridge_token'])).trim();
  TOKEN_CACHE.value = value;
  TOKEN_CACHE.at = Date.now();
  return value;
}
async function gatePresent() {
  try {
    const token = await bridgeToken();
    const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/a11y/status`, {
      method: 'POST',
      headers: { 'x-dsh-bridge-token': token },
      signal: AbortSignal.timeout(4000),
    });
    const json = await res.json();
    if (json?.ok) return Number(json.gatePending ?? 0) > 0;
  } catch {
    // fall through to the dumpsys scan
  }
  const dump = await adb(['shell', 'dumpsys', 'notification', '--noredact']);
  const start = dump.indexOf('Notification List:');
  const end = dump.indexOf('Notification attention state:');
  const active = start >= 0 ? dump.slice(start, end > start ? end : undefined) : dump;
  return /NotificationRecord\([^)]*pkg=dev\.dsh\.spike[^)]*channel=dsh_gate/.test(active);
}

async function main() {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    // Skip the screen entirely while no gate prompt is live: uiautomator dumps
    // briefly unbind the accessibility service the model is working with.
    if (!(await gatePresent())) {
      await sleep(1000);
      continue;
    }
    // A gate menu may already be open (e.g. left from a previous attempt).
    let xml = await dumpUi();
    for (const label of LABELS) {
      const at = center(xml, label);
      if (at) {
        await adb(['shell', 'input', 'tap', String(at[0]), String(at[1])]);
        console.log(`tapped "${label}" (menu already open)`);
        await adb(['shell', 'input', 'keyevent', 'BACK']); // close the shade: it must not cover the app the model reads
        return;
      }
    }

    await adb(['shell', 'input', 'swipe', '300', '20', '300', '1500', '350']);
    await sleep(900);
    xml = await dumpUi();
    const row = [...xml.matchAll(/<node [^>]*text="([^"]*DSH 请求[^"]*)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)][0];
    if (row) {
      const [, , x1, y1, x2, y2] = row.map(Number);
      const cx = Math.round((x1 + x2) / 2);
      const cy = Math.round((y1 + y2) / 2);
      await adb(['shell', 'input', 'swipe', String(cx), String(cy), String(cx), String(cy), '800']);
      await sleep(900);
      const menu = await dumpUi();
      for (const label of LABELS) {
        const at = center(menu, label);
        if (at) {
          await adb(['shell', 'input', 'tap', String(at[0]), String(at[1])]);
          console.log(`tapped "${label}" (gate long-press menu)`);
          await adb(['shell', 'input', 'keyevent', 'BACK']); // close the shade: it must not cover the app the model reads
          return;
        }
      }
    }
    await adb(['shell', 'input', 'keyevent', 'BACK']);
    await sleep(1200);
  }
  console.error(`no gate prompt found within ${TIMEOUT_MS}ms`);
  process.exit(1);
}

main();
