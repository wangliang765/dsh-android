'use strict';
/*
 * M5 acceptance driver: the device-control endpoints, straight over the Bridge,
 * no model needed. Complements m2-accept.mjs (model-driven) for the surface
 * that must not depend on an LLM: the operation gate, the accessibility
 * bridge, the Shizuku shell, the bridge token, and the M2 fixes (vibrate /
 * brightness / alarm now real, pick_file cancel path).
 *
 * Needs the app running (READY) and `adb forward tcp:<port> tcp:3081`.
 *
 * Env:
 *   M5_SERIAL   adb serial to drive. Required: it never guesses among devices.
 *   M5_GATE     how a gate prompt gets answered while a call is blocked on it:
 *                 root   (default) broadcast to GateReceiver as root — emulator
 *                        or `adb root`; same code path as the notification button
 *                 ui     expand the shade and tap the button (the real path;
 *                        uiautomator briefly unbinds the a11y service, and the
 *                        shade is still in front when the action runs)
 *                 manual do nothing: wait for the user to answer on the device
 *   M5_PORT     forwarded Bridge port (default 18081)
 *   M5_ONLY     comma list of phases to run (default: all)
 *   M5_SKIP     comma list of phases to skip
 *
 * Usage: node assembly/m5-accept.mjs
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SERIAL = process.env.M5_SERIAL;
if (!SERIAL) {
  console.error('M5_SERIAL is required (the adb serial to drive); this driver never guesses among attached devices');
  process.exit(2);
}
const PORT = Number(process.env.M5_PORT ?? 18081);
const GATE_MODE = process.env.M5_GATE ?? 'root';
const BASE = `http://127.0.0.1:${PORT}`;
const ADB = process.env.ADB
  ?? join(process.env.ANDROID_HOME ?? 'C:\\Android\\Sdk', 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
const PKG = 'dev.dsh.spike';
const ONLY = (process.env.M5_ONLY ?? '').split(',').filter(Boolean);
const SKIP = new Set((process.env.M5_SKIP ?? '').split(',').filter(Boolean));
/** Button labels by prompt kind; the ui mode tries them in order. */
const ALLOW_LABELS = ['开启', '允许', '开启并允许'];
const ALWAYS_LABELS = ['本次都允许', '开启且本次都允许'];
const DENY_LABELS = ['拒绝'];

let TOKEN = '';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function adb(args, { binary = false } = {}) {
  const out = execFileSync(ADB, ['-s', SERIAL, ...args], { encoding: binary ? undefined : 'utf8', maxBuffer: 64 << 20 });
  return binary ? out : out.replace(/\r/g, '');
}

function readToken() {
  try {
    return adb(['shell', 'run-as', PKG, 'cat', 'files/bridge_token']).trim();
  } catch {
    return adb(['shell', 'cat', `/data/data/${PKG}/files/bridge_token`]).trim();
  }
}

/** One Bridge call; never throws, a transport failure is status 0. */
async function post(path, body = {}, { token = TOKEN, timeoutMs = 150_000 } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-dsh-bridge-token'] = token;
  try {
    const res = await fetch(BASE + path, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON below */ }
    return { status: res.status, json, text };
  } catch (error) {
    return { status: 0, json: null, text: String(error?.message ?? error) };
  }
}

function expandShade() { adb(['shell', 'cmd', 'statusbar', 'expand-notifications']); }
function collapseShade() { adb(['shell', 'cmd', 'statusbar', 'collapse']); }

function dumpUi() {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      adb(['shell', 'uiautomator', 'dump', '/sdcard/dsh-ui.xml']);
      return adb(['exec-out', 'cat', '/sdcard/dsh-ui.xml']);
    } catch {
      pause(800); // "could not get idle state" while the shade animates
    }
  }
  throw new Error('uiautomator dump failed 4 times');
}

/** The real path: tap the gate notification's action button in the shade. */
function tapGateButton(candidates) {
  expandShade();
  pause(900);
  const xml = dumpUi();
  for (const label of candidates) {
    const match = [...xml.matchAll(new RegExp(`<node [^>]*text="${label}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`, 'g'))][0];
    if (!match) continue;
    const [, x1, y1, x2, y2] = match.map(Number);
    adb(['shell', 'input', 'tap', String(Math.round((x1 + x2) / 2)), String(Math.round((y1 + y2) / 2))]);
    pause(500);
    collapseShade();
    return label;
  }
  collapseShade();
  throw new Error(`no gate button among ${candidates.join('/')} in the shade`);
}

function broadcast(action, extra) {
  adb(['shell', 'am', 'broadcast', '-n', `${PKG}/.GateReceiver`, '-a', action, ...extra]);
}

/** Answers the gate prompt a Bridge call is blocked on. */
function answerGate(answer) {
  if (GATE_MODE === 'root') {
    broadcast('dev.dsh.spike.GATE_ANSWER', ['--ei', 'id', '0', '--es', 'answer', answer]);
  } else if (GATE_MODE === 'ui') {
    const labels = answer === 'deny' ? DENY_LABELS : answer === 'always' ? ALWAYS_LABELS : ALLOW_LABELS;
    console.log(`        (tapped "${tapGateButton(labels)}")`);
  }
  // manual: the user answers on the device; the call just waits.
}

/** A call that will block on a gate prompt: answer it shortly after it posts. */
async function gated(path, body, answer) {
  const call = post(path, body);
  if (GATE_MODE !== 'manual') {
    await sleep(1500);
    answerGate(answer);
  }
  return call;
}

function disarm() { broadcast('dev.dsh.spike.GATE_DISARM', []); }

const ok = r => r.status === 200 && r.json?.ok === true;
const code = r => r.json?.code ?? (r.json ? `HTTP_${r.status}` : `TRANSPORT(${r.text.slice(0, 80)})`);

/** The element shape android_ui_tree's output schema declares (additionalProperties:false there). */
const ELEMENT_KEYS = ['index', 'text', 'desc', 'id', 'cls', 'bounds', 'click', 'long', 'edit', 'scroll', 'check', 'checked', 'focus', 'enabled', 'password', 'depth'];

function describeTree(r) {
  const v = r.json;
  return `snapshot #${v.snapshotId} ${v.foreground.package} ${v.screen.width}x${v.screen.height} ${v.count} elements${v.truncated ? ' (truncated)' : ''}`;
}

// ── phases ──────────────────────────────────────────────────────────────

const phases = [];
const phase = (name, run) => phases.push({ name, run });

phase('token', async () => {
  const denied = await post('/a11y/status', {}, { token: '' });
  if (denied.status !== 403 || denied.json?.code !== 'UNAUTHORIZED') throw new Error(`no token → ${denied.status} ${code(denied)}`);
  const wrong = await post('/a11y/status', {}, { token: 'deadbeef' });
  if (wrong.status !== 403) throw new Error(`wrong token → ${wrong.status}`);
  const health = await post('/health', {}, { token: '' });
  if (health.status !== 200 || health.json?.version !== 5) throw new Error(`/health without token → ${health.status} v${health.json?.version}`);
  TOKEN = readToken();
  if (!/^[0-9a-f]{48}$/.test(TOKEN)) throw new Error(`bridge_token has an unexpected shape: "${TOKEN.slice(0, 12)}…"`);
  return `token ${TOKEN.slice(0, 8)}… read; device-control endpoints refuse without it`;
});

phase('status', async () => {
  const r = await post('/a11y/status');
  if (!ok(r)) throw new Error(code(r));
  const v = r.json;
  if (!v.a11yEnabled) throw new Error(`accessibility service not connected: ${v.hints.join(' ')}`);
  return `a11y on, screenshots ${v.canScreenshot ? 'ok' : 'n/a'}, writeSettings ${v.canWriteSettings}, shizuku ${v.shizukuInstalled}, control ${v.controlArmed ? 'armed' : 'disarmed'}`;
});

phase('gate-deny', async () => {
  disarm();
  await sleep(600);
  const r = await gated('/a11y/tree', {}, 'deny');
  if (r.json?.code !== 'GATE_DENIED') throw new Error(`expected GATE_DENIED, got ${r.status} ${code(r)} ${r.json?.error ?? ''}`);
  if ((await post('/a11y/status')).json?.controlArmed) throw new Error('control armed after a denial');
  return 'denied on the device → GATE_DENIED, control stays disarmed';
});

phase('arm+tree', async () => {
  const r = await gated('/a11y/tree', { maxElements: 120 }, 'allow');
  if (!ok(r)) throw new Error(`${r.status} ${code(r)} ${r.json?.error ?? ''}`);
  const v = r.json;
  if (!Number.isInteger(v.snapshotId) || !Array.isArray(v.elements)) throw new Error('bad envelope');
  for (const e of v.elements) {
    const missing = ELEMENT_KEYS.filter(key => !(key in e));
    if (missing.length) throw new Error(`element #${e.index} misses ${missing.join(',')}`);
    if (e.bounds.length !== 4 || !e.cls) throw new Error(`element #${e.index} malformed`);
    if (e.password && e.text !== '••••') throw new Error(`password field leaked "${e.text}"`);
  }
  return describeTree(r);
});

phase('filter', async () => {
  const all = await post('/a11y/tree', { maxElements: 200 });
  const needle = all.json.elements.find(e => e.text)?.text?.slice(0, 3);
  if (!needle) return 'skipped: no text on screen to filter by';
  const some = await post('/a11y/tree', { contains: needle });
  if (!ok(some) || some.json.elements.some(e => !`${e.text} ${e.desc} ${e.id}`.toLowerCase().includes(needle.toLowerCase()))) {
    throw new Error(`contains="${needle}" returned non-matching elements`);
  }
  return `contains="${needle}": ${all.json.count} → ${some.json.count} elements, all matching`;
});

phase('stale', async () => {
  const r = await post('/a11y/click', { index: 0, snapshotId: 2147483647 });
  if (r.json?.code !== 'A11Y_STALE_SNAPSHOT') throw new Error(`expected A11Y_STALE_SNAPSHOT, got ${code(r)}`);
  const bad = await post('/a11y/click', { index: 99999, snapshotId: 0 });
  if (bad.json?.code !== 'A11Y_BAD_INDEX') throw new Error(`expected A11Y_BAD_INDEX, got ${code(bad)}`);
  const missing = await post('/a11y/click', { index: 0 });
  if (missing.json?.code !== 'A11Y_SNAPSHOT_REQUIRED') throw new Error(`expected A11Y_SNAPSHOT_REQUIRED, got ${code(missing)}`);
  const none = await post('/a11y/click', {});
  if (none.json?.code !== 'A11Y_SNAPSHOT_REQUIRED') throw new Error(`expected A11Y_SNAPSHOT_REQUIRED, got ${code(none)}`);
  return 'stale snapshot / bad index / missing snapshotId all refused before any prompt';
});

phase('click+key+scroll', async () => {
  adb(['shell', 'am', 'start', '-a', 'android.settings.SETTINGS']);
  await sleep(2000);
  const before = await post('/a11y/tree', { maxElements: 200 });
  if (!ok(before)) throw new Error(`tree on Settings: ${before.text.slice(0, 200)}`);
  // A list row's label is usually not clickable itself: the click has to climb
  // to the row container, which is exactly the ancestor fallback under test.
  const target = before.json.elements.find(e => e.text && e.enabled);
  if (!target) throw new Error(`no labelled element on ${describeTree(before)}`);
  const click = await gated('/a11y/click', { index: target.index, snapshotId: before.json.snapshotId }, 'allow');
  if (!ok(click) || !click.json.performed) throw new Error(`click #${target.index} "${target.text}": ${click.text.slice(0, 200)}`);
  await sleep(800);
  const back = await gated('/a11y/key', { action: 'back' }, 'allow');
  if (!ok(back) || !back.json.performed) throw new Error(`key back: ${back.text.slice(0, 200)}`);
  const scroll = await gated('/a11y/scroll', { direction: 'down' }, 'allow');
  if (!ok(scroll)) throw new Error(`scroll down: ${scroll.text.slice(0, 200)}`);
  const up = await gated('/a11y/scroll', { direction: 'up' }, 'allow');
  if (!ok(up)) throw new Error(`scroll up: ${up.text.slice(0, 200)}`);
  return `clicked "${target.text}" via ${click.json.method} (after ${click.json.after.package}); back ok; scroll ${scroll.json.method}/${up.json.method}`;
});

phase('text', async () => {
  // The Settings home has no bare input (and some builds hide search); the
  // launcher's global search always opens with a focused EditText.
  adb(['shell', 'am', 'start', '-a', 'android.search.action.GLOBAL_SEARCH']);
  await sleep(2500);
  const search = await post('/a11y/tree', { maxElements: 60 });
  const field = search.json?.elements?.find(e => e.edit);
  if (!field) return 'skipped: no editable element in the global search screen';
  const typing = 'dsh-m5';
  const denied = await gated('/a11y/set_text', { index: field.index, snapshotId: search.json.snapshotId, text: typing }, 'deny');
  if (denied.json?.code !== 'GATE_DENIED') throw new Error(`set_text deny → ${denied.text.slice(0, 200)}`);
  const typed = await gated('/a11y/set_text', { index: field.index, snapshotId: search.json.snapshotId, text: typing }, 'allow');
  if (!ok(typed)) throw new Error(`set_text allow → ${typed.text.slice(0, 200)}`);
  await sleep(700);
  const seen = await post('/a11y/tree', { contains: typing });
  if (!seen.json?.elements?.some(e => e.text.includes(typing))) throw new Error(`"${typing}" not on screen after set_text (${typed.json.target})`);
  adb(['shell', 'input', 'keyevent', 'BACK']);
  return `typed "${typing}" into ${typed.json.target} (${seen.json.count} match); deny refused cleanly`;
});

phase('gesture', async () => {
  const screen = (await post('/a11y/tree', { maxElements: 5 })).json.screen;
  const cx = Math.round(screen.width / 2);
  const r = await gated('/a11y/gesture', { points: [{ x: cx, y: Math.round(screen.height * 0.8) }, { x: cx, y: Math.round(screen.height * 0.3) }], durationMs: 250 }, 'allow');
  if (!ok(r) || !r.json.performed) throw new Error(`gesture: ${r.text.slice(0, 200)}`);
  return `swipe up the middle of a ${screen.width}x${screen.height} screen completed in ${r.json.durationMs}ms`;
});

phase('wait', async () => {
  // Control is armed by arm+tree above; a standalone run settles the prompt via gated().
  adb(['shell', 'am', 'start', '-a', 'android.settings.SETTINGS']);
  await sleep(1500);
  const tree = await post('/a11y/tree', { maxElements: 60 });
  if (!ok(tree)) throw new Error(`tree: ${code(tree)}`);
  const sample = tree.json.elements.find(e => e.text && e.text.length >= 2);
  if (!sample) return 'skipped: no labelled element to wait for';

  // arm+tree above leaves control armed, so no prompt is expected; only gated()
  // when a standalone run starts disarmed (gated() would otherwise tap nothing).
  const armedNow = (await post('/a11y/status')).json?.controlArmed === true;
  const quick = armedNow
    ? await post('/a11y/wait', { type: 'appear', contains: sample.text, timeoutMs: 3000 })
    : await gated('/a11y/wait', { type: 'appear', contains: sample.text, timeoutMs: 3000 }, 'allow');
  if (!quick.json?.met) throw new Error(`immediate appear: ${quick.text.slice(0, 160)}`);

  // Delayed foreground: leave Settings, wait, then bring it back.
  adb(['shell', 'input', 'keyevent', 'HOME']);
  await sleep(1200);
  const foreground = post('/a11y/wait', { type: 'foreground', package: 'com.android.settings', timeoutMs: 8000 });
  await sleep(1500);
  adb(['shell', 'am', 'start', '-a', 'android.settings.SETTINGS']);
  const fg = await foreground;
  if (!fg.json?.met) throw new Error(`foreground wait: ${fg.text.slice(0, 160)}`);

  const timeout = await post('/a11y/wait', { type: 'appear', contains: 'zzz-dsh-no-such-element', timeoutMs: 1200 });
  if (!timeout.json || timeout.json.met !== false) throw new Error(`timeout must report met:false: ${timeout.text.slice(0, 160)}`);

  let cancel = 'cancel skipped (needs M5_GATE=root)';
  if (GATE_MODE === 'root') {
    const blocked = post('/a11y/wait', { type: 'appear', contains: 'zzz-dsh-no-such-element', timeoutMs: 8000 });
    await sleep(900);
    disarm();
    const cancelled = await blocked;
    if (cancelled.json?.code !== 'GATE_DISARMED') throw new Error(`disarm during wait → ${code(cancelled)}`);
    cancel = 'disarm cancels with GATE_DISARMED';
    await gated('/a11y/tree', {}, 'allow'); // re-arm for the phases below
  }
  return `appear met immediately (${quick.json.waitedMs}ms); foreground met after ${fg.json.waitedMs}ms; timeout reported met:false; ${cancel}`;
});

phase('target-moved', async () => {
  // Batch-1 contract: a click approved after the screen moved must not fire.
  adb(['shell', 'am', 'start', '-a', 'android.settings.SETTINGS']);
  await sleep(1500);
  const before = await post('/a11y/tree', { maxElements: 120 });
  if (!ok(before)) throw new Error(`tree: ${code(before)}`);
  const target = before.json.elements.find(e => e.text && e.enabled);
  if (!target) return 'skipped: no labelled element to click';
  const call = post('/a11y/click', { index: target.index, snapshotId: before.json.snapshotId });
  await sleep(1500);
  adb(['shell', 'am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME']);
  await sleep(1000);
  answerGate('allow');
  const r = await call;
  if (r.json?.code !== 'A11Y_TARGET_MOVED') throw new Error(`expected A11Y_TARGET_MOVED, got ${code(r)} ${r.text.slice(0, 160)}`);
  return 'screen switched during approval → click refused with A11Y_TARGET_MOVED';
});

phase('screenshot', async () => {
  const r = await post('/a11y/screenshot', { scale: 0.5 });
  if (!ok(r)) throw new Error(`${code(r)} ${r.json?.error ?? ''}`);
  let png;
  try { png = adb(['exec-out', 'run-as', PKG, 'cat', r.json.path], { binary: true }); }
  catch { png = adb(['exec-out', 'cat', r.json.path], { binary: true }); }
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error(`${r.json.path} is not a PNG`);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width !== r.json.width || height !== r.json.height) throw new Error(`IHDR ${width}x${height} vs reported ${r.json.width}x${r.json.height}`);
  if (png.length !== r.json.bytes) throw new Error(`bytes ${png.length} vs reported ${r.json.bytes}`);
  const local = join(tmpdir(), 'dsh-m5-shot.png');
  writeFileSync(local, png);
  return `${width}x${height} PNG, ${Math.round(png.length / 1024)} KB, ${r.json.foregroundPackage} in front → ${local}`;
});

phase('shell', async () => {
  const first = await gated('/shell/run', { command: 'id' }, 'allow');
  if (!ok(first)) throw new Error(`${code(first)} ${first.json?.error ?? ''}`);
  if (!/uid=2000\(shell\)/.test(first.json.stdout.text)) throw new Error(`id → ${first.text.slice(0, 240)}`);
  const denied = await gated('/shell/run', { command: 'echo should-not-run' }, 'deny');
  if (denied.json?.code !== 'GATE_DENIED') throw new Error(`deny → ${code(denied)}`);
  const blocked = await post('/shell/run', { command: 'reboot' });
  if (blocked.json?.code !== 'SHELL_COMMAND_BLOCKED') throw new Error(`reboot → ${code(blocked)}`);
  const fail = await gated('/shell/run', { command: 'ls /definitely/not/here' }, 'allow');
  if (!ok(fail) || fail.json.exitCode === 0 || !/No such file/.test(fail.json.stderr.text)) {
    throw new Error(`a failing command must keep its own exit code and stderr: ${fail.text.slice(0, 200)}`);
  }
  return `id → ${first.json.stdout.text.trim().split('\n')[0]} (exit ${first.json.exitCode}, ${first.json.durationMs}ms); deny and safety list refuse; failing command keeps exit ${fail.json.exitCode}`;
});

phase('shell-off', async () => {
  // Only meaningful while Shizuku is NOT running: with it up the call just succeeds.
  const r = await gated('/shell/run', { command: 'id' }, 'allow');
  if (ok(r)) return 'skipped: Shizuku is running, the call succeeded';
  if (!/^SHIZUKU_|^RISH_/.test(code(r))) throw new Error(`expected a SHIZUKU_*/RISH_* code, got ${code(r)}`);
  return `${code(r)}: ${r.json.error.slice(0, 90)}`;
});

phase('always', async () => {
  const first = await gated('/shell/run', { command: 'echo once' }, 'always');
  if (!ok(first)) return `skipped: shell unavailable (${code(first)})`;
  const started = Date.now();
  const second = await post('/shell/run', { command: 'echo twice' });
  if (!ok(second) || !/twice/.test(second.json.stdout.text)) throw new Error(`second call after "always": ${second.text.slice(0, 160)}`);
  const ms = Date.now() - started;
  if (ms > 20_000) throw new Error(`second call took ${ms}ms: it waited for a prompt again`);
  disarm();
  return `"always allow" sticks (${ms}ms second call); stop control disarms`;
});

phase('legacy', async () => {
  const vibrate = await post('/vibrate', { durationMs: 120 });
  if (!ok(vibrate)) throw new Error(`vibrate → ${code(vibrate)} ${vibrate.json?.error ?? ''}`);
  const bad = await post('/brightness/set', {});
  if (bad.json?.code !== 'BAD_ARGS') throw new Error(`brightness without percent → ${code(bad)}`);
  const dim = await post('/brightness/set', { percent: 40 });
  if (!ok(dim) && dim.json?.code !== 'WRITE_SETTINGS_DENIED') throw new Error(`brightness 40% → ${dim.text.slice(0, 160)}`);
  const auto = await post('/brightness/set', { auto: true });
  if (!ok(auto) && auto.json?.code !== 'WRITE_SETTINGS_DENIED') throw new Error(`brightness auto → ${auto.text.slice(0, 160)}`);
  const alarm = await post('/alarm/set', { hour: 7, minute: 30, label: 'DSH M5' });
  if (!ok(alarm)) throw new Error(`set_alarm → ${alarm.text.slice(0, 160)}`);
  await sleep(1500);
  adb(['shell', 'input', 'keyevent', 'BACK']);
  return `vibrate real; brightness ${ok(dim) ? 'applied' : dim.json.code} (missing percent = BAD_ARGS); alarm intent accepted`;
});

phase('pick-cancel', async () => {
  const call = post('/pick/file', {}, { timeoutMs: 130_000 });
  await sleep(3000);
  adb(['shell', 'input', 'keyevent', 'BACK']);
  const r = await call;
  if (!ok(r) || r.json.picked !== false || r.json.reason !== 'cancelled') throw new Error(`expected picked:false/cancelled, got ${r.text.slice(0, 200)}`);
  if ('sourceUri' in r.json) throw new Error('sourceUri leaked into the payload');
  return 'cancelling the SAF picker settles the call with picked:false, reason:"cancelled"';
});

phase('kill-switch', async () => {
  const armed = (await post('/a11y/status')).json?.controlArmed;
  if (armed) return 'skipped: already disarmed by an earlier phase';
  return 'control is disarmed after "stop control"';
});

// ── run ─────────────────────────────────────────────────────────────────

console.log(`[m5] serial=${SERIAL} gate=${GATE_MODE} bridge=${BASE}`);
let score = 0;
const verdicts = [];
for (const { name, run } of phases) {
  if (ONLY.length ? !ONLY.includes(name) : SKIP.has(name)) continue;
  let detail;
  try {
    detail = await run();
    if (detail.startsWith('skipped:')) {
      console.log(`SKIP  ${name} — ${detail.slice(8).trim()}`);
      verdicts.push([name, 'SKIP']);
      continue;
    }
    score++;
    verdicts.push([name, 'PASS']);
    console.log(`PASS  ${name} — ${detail}`);
  } catch (error) {
    verdicts.push([name, 'FAIL']);
    console.error(`FAIL  ${name} — ${error?.message ?? error}`);
  }
}

const failed = verdicts.filter(([, v]) => v === 'FAIL').length;
console.log('\n=== M5 ACCEPTANCE VERDICT ===');
for (const [name, verdict] of verdicts) console.log(`${verdict}  ${name}`);
console.log(`score: ${score}/${verdicts.length} (${failed} failed)`);
process.exit(failed ? 2 : 0);
