#!/usr/bin/env node
/*
 * Shizuku shell probe: drives /shell/run end-to-end on a user build, answering
 * the two on-device prompts by hand-off automation.
 *
 * Two prompt kinds are handled:
 *   1. DSH gate notification. On HyperOS 3 its action buttons do NOT render in
 *      the shade or heads-up — they exist only in the long-press menu of the
 *      notification card. The probe opens the shade, long-presses the card and
 *      taps "本次都允许" (else "允许").
 *   2. Shizuku's per-app authorization dialog (first use only), a normal
 *      activity whose "允许" is tapped when it appears.
 *
 * HyperOS 3 freezes background apps with its "Greezer" policy: while Shizuku
 * sits cached, the loader's REQUEST_BINDER broadcast is denied and the call
 * ends in SHIZUKU_UNAUTHORIZED even though the app is authorized. The probe
 * therefore brings Shizuku to the foreground first — which is also the manual
 * workaround a user applies.
 *
 * Env:
 *   M5_SERIAL  adb serial (required, never guessed)
 *   M5_PORT    forwarded Bridge port (default 18081)
 *   CMD        shell command to run (default "id")
 *
 * Usage: node assembly/shizuku-shell-probe.mjs
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';

const SERIAL = process.env.M5_SERIAL;
if (!SERIAL) {
  console.error('M5_SERIAL is required (the adb serial to drive)');
  process.exit(2);
}
const PORT = Number(process.env.M5_PORT ?? 18081);
const COMMAND = process.env.CMD ?? 'id';
const BASE = `http://127.0.0.1:${PORT}`;
const ADB = process.env.ADB
  ?? join(process.env.ANDROID_HOME ?? 'C:\\Android\\Sdk', 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
const PKG = 'dev.dsh.spike';
const SHIZUKU = 'moe.shizuku.privileged.api';

/** Gate long-press menu labels, preferred first. */
const GATE_ALWAYS = ['开启且本次都允许', '本次都允许'];
const GATE_ANY = ['开启并允许', '允许', '始终允许'];
const GATE_ROW = /DSH 请求/;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function adb(args) {
  return new Promise((resolve, reject) => {
    execFile(ADB, ['-s', SERIAL, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 }, (err, stdout) => {
      if (err) reject(err); else resolve(String(stdout).replace(/\r/g, ''));
    });
  });
}

async function token() {
  return (await adb(['shell', 'run-as', PKG, 'cat', 'files/bridge_token'])).trim();
}

async function dumpUi() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await adb(['shell', 'uiautomator', 'dump', '/sdcard/dsh-ui.xml']);
      return await adb(['exec-out', 'cat', '/sdcard/dsh-ui.xml']);
    } catch {
      await sleep(600);
    }
  }
  return '';
}

/** Center of the first node whose text equals {@code text}, or null. */
function center(xml, text) {
  const m = xml.match(new RegExp(`<node [^>]*text="${text}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`));
  if (!m) return null;
  const [, x1, y1, x2, y2] = m.map(Number);
  return [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)];
}

async function tap(at) {
  await adb(['shell', 'input', 'tap', String(at[0]), String(at[1])]);
}

/** Taps the first present label from the two lists; returns the label or null. */
async function tapLabel(xml, lists) {
  for (const list of lists) {
    for (const label of list) {
      const at = center(xml, label);
      if (at) {
        await tap(at);
        return label;
      }
    }
  }
  return null;
}

/** Long-presses the gate card in the open shade and taps an action; null if absent. */
async function answerGateInShade() {
  const xml = await dumpUi();
  const row = [...xml.matchAll(/<node [^>]*text="([^"]*DSH 请求[^"]*)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)][0];
  if (!row) return null;
  const [, , x1, y1, x2, y2] = row.map(Number);
  const cx = Math.round((x1 + x2) / 2);
  const cy = Math.round((y1 + y2) / 2);
  await adb(['shell', 'input', 'swipe', String(cx), String(cy), String(cx), String(cy), '800']);
  await sleep(900);
  const menu = await dumpUi();
  return tapLabel(menu, [GATE_ALWAYS, GATE_ANY]);
}

async function main() {
  const tk = await token();
  console.log(`token ${tk.slice(0, 8)}…, command: ${COMMAND}`);

  // Unfreeze Shizuku: while cached, HyperOS Greezer drops the loader's
  // REQUEST_BINDER broadcast and the call times out as unauthorized.
  await adb(['shell', 'am', 'start', '-n', `${SHIZUKU}/moe.shizuku.manager.MainActivity`]).catch(() => {});
  await sleep(1500);

  const started = Date.now();
  const call = fetch(BASE + '/shell/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-bridge-token': tk },
    body: JSON.stringify({ command: COMMAND }),
    signal: AbortSignal.timeout(180_000),
  }).then(async res => ({ status: res.status, text: await res.text() }))
    .catch(e => ({ status: 0, text: String(e?.message ?? e) }));

  let settled = false;
  call.then(() => { settled = true; });

  const actions = [];
  while (!settled && Date.now() - started < 172_000) {
    // 1) A dialog already on screen (Shizuku permission, or a gate menu we left open).
    let label = await tapLabel(await dumpUi(), [GATE_ALWAYS, GATE_ANY]);
    if (label) {
      actions.push(`${label}@${((Date.now() - started) / 1000).toFixed(1)}s`);
      console.log(`  tapped "${label}" (on-screen dialog)`);
      await sleep(1000);
      continue;
    }

    // 2) The gate notification: open the shade, long-press its card, tap an action.
    await adb(['shell', 'input', 'swipe', '300', '20', '300', '1500', '350']);
    await sleep(900);
    label = await answerGateInShade();
    if (label) {
      actions.push(`${label}@${((Date.now() - started) / 1000).toFixed(1)}s`);
      console.log(`  tapped "${label}" (gate long-press menu)`);
    }
    await adb(['shell', 'input', 'keyevent', 'BACK']);
    await sleep(900);
  }

  const result = await call;
  console.log(`\nstatus ${result.status}, ${((Date.now() - started) / 1000).toFixed(1)}s, actions: ${actions.join(', ') || 'none'}`);
  let json;
  try { json = JSON.parse(result.text); } catch { /* raw below */ }
  if (json) {
    if (json.ok && json.stdout) {
      console.log(`\nVERDICT: shell works (${json.durationMs}ms, exit ${json.exitCode}) — ${json.stdout.text.trim().split('\n')[0]}`);
      console.log(json.stdout.text.trim());
    } else if (json.code?.startsWith('SHIZUKU_') || json.code?.startsWith('RISH_')) {
      console.log(`\nVERDICT: shell NOT available — ${json.code}: ${json.error}`);
    } else if (json.code) {
      console.log(`\nVERDICT: inconclusive — ${json.code}: ${json.error}`);
    } else {
      console.log(JSON.stringify(json, null, 2));
    }
  } else {
    console.log(result.text.slice(0, 2000));
  }
  process.exit(0);
}

main();
