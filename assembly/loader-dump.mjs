'use strict';
/*
 * PC smoke: boot-check the DEPLOYED payload through the REAL CLI launcher.
 *
 * Writes the device's overlay (android.patch.yml + the generated
 * user-plugins.patch.yml fragment) into a temp profile's user patch layer,
 * then runs `bin.js --profile web --dump-config` and asserts on the COMPOSED
 * tree. This is the check that distinguishes "the overlay rows parsed" from
 * "the plugins really composed into the tree" — the latter is what the device
 * needs. It also fails loud when upstream skips a bundle: 0.2.x reports
 * "skipping profile bundle <name>" on stderr and CONTINUES, which on a device
 * would mean booting without the web GUI.
 *
 * Usage: node assembly/loader-dump.mjs
 */
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const payload = join(here, 'payload', 'dsh');
const binJs = join(payload, 'lib', 'bin.js');

const shipped = [
  readFileSync(join(here, '..', 'patches', 'android.patch.yml'), 'utf8'),
  existsSync(join(here, 'generated', 'user-plugins.patch.yml'))
    ? readFileSync(join(here, 'generated', 'user-plugins.patch.yml'), 'utf8')
    : '',
].join('\n');

const home = mkdtempSync(join(tmpdir(), 'dsh-dump-'));
process.env.DSH_HOME = home;
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.DSH_PERMISSION_MODE = 'danger-full-access';
process.env.DSH_TELEMETRY_DISABLED = '1';

const profilePatch = join(home, 'profiles', 'web', 'cordis.patch.yml');

// [1/2] first invocation initializes the named profile (template + empty user
// layer); exit code is irrelevant, the files are what matters.
try {
  execFileSync(process.execPath, [binJs, '--profile', 'web', '--dump-config'], {
    env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch { /* profile init writes happen regardless of dump exit */ }
if (!existsSync(profilePatch)) {
  console.error('[dump] FAIL — profile init did not create the profile patch layer');
  process.exit(1);
}
// The device's patch layer IS the shipped overlay; on PC we also neutralise the
// win32-only pwsh rows, which do not exist on Android.
writeFileSync(profilePatch, shipped + '\n- id: pwsh-sandbox\n  disabled: true\n');

// [2/2] dump the composed tree with the overlay applied.
let dump = '';
let stderr = '';
try {
  const out = execFileSync(process.execPath, [binJs, '--profile', 'web', '--dump-config'], {
    env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  dump = out;
} catch (error) {
  dump = error.stdout ?? '';
  stderr = error.stderr ?? '';
  console.error('[dump] FAIL — dump-config exited non-zero');
}

const failures = [];
const notes = [];

// Fail loud on upstream bundle skips: a skipped bundle silently degrades the
// device (no web GUI, no shell rows) while the launcher still exits 0.
const skipped = [...dump.matchAll(/skipping profile bundle "([^"]+)"/g)].map(m => m[1]);
if (skipped.length) failures.push(`upstream skipped bundle(s): ${[...new Set(skipped)].join(', ')}`);
if (stderr.includes('skipping profile bundle')) failures.push('bundle-skip warning on stderr');

// Rows the overlay inserts or disables MUST appear in the composed tree.
const mustHave = [
  'bash-local',
  'directory-picker-browse',
  '@dsh-external/dsh-plugin-toggle',
  '@dsh-external/dsh-vision-bridge',
];
for (const needle of mustHave) {
  if (!dump.includes(needle)) failures.push(`composed tree missing ${needle}`);
}

// pty-backed rows must not survive ENABLED. The dump prints `name:` lines;
// a `dsh-terminal` row is acceptable only when disabled upstream (absent from
// the tree is equally fine).
const rowBlocks = dump.split('\n- id:').slice(1);
const enabledTerminal = [];
for (const block of rowBlocks) {
  const name = block.match(/name:\s*'?([^\n']+)'?/)?.[1] ?? '';
  if (!/^@deepseek-ai\/dsh-(terminal|tool-bash-persistent|tool-pwsh-persistent)/.test(name)) continue;
  if (!/^\s*disabled:\s*true/m.test(block)) enabledTerminal.push(name);
}
if (enabledTerminal.length) {
  failures.push(`enabled pty-backed rows in composed tree: ${[...new Set(enabledTerminal)].join(', ')}`);
}

const entryCount = (dump.match(/^- id: /gm) ?? []).length;
notes.push(`composed entries: ${entryCount}`);
if (entryCount < 40) failures.push(`suspiciously few composed entries (${entryCount}); a bundle layer likely did not compose`);

console.log(`[dump] ${notes.join('; ')}`);
for (const f of failures) console.error(`[dump] FAIL — ${f}`);
if (!failures.length) console.log('[dump] OK — overlay composed, port plugins mounted, no bundle skipped');

try { rmSync(home, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
process.exit(failures.length ? 1 : 0);
