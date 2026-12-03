'use strict';
/*
 * PC boot smoke: start the DEPLOYED payload's real `web` server with the
 * device's overlay written into a temp profile, wait for the ready line, probe
 * the GUI root, then stop. Complements loader-dump.mjs (composition check)
 * with "the plugins really applied at runtime": defineTool and the real
 * ToolsService.register (schema + duplicate-name checks) only run here, so a
 * port plugin with a bad tool schema fails this smoke instead of the device.
 *
 * Usage: node assembly/boot-smoke.mjs [port]   (default 13099)
 */
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const payload = join(here, 'payload', 'dsh');
const binJs = join(payload, 'lib', 'bin.js');
const port = Number(process.argv[2] ?? 13099);
const readyMs = Number(process.env.BOOT_SMOKE_READY_MS ?? 180_000);

const shipped = [
  readFileSync(join(here, '..', 'patches', 'android.patch.yml'), 'utf8'),
  existsSync(join(here, 'generated', 'user-plugins.patch.yml'))
    ? readFileSync(join(here, 'generated', 'user-plugins.patch.yml'), 'utf8')
    : '',
].join('\n');

const home = mkdtempSync(join(tmpdir(), 'dsh-boot-'));
const env = {
  ...process.env,
  DSH_HOME: home,
  HOME: home,
  USERPROFILE: home,
  DSH_PERMISSION_MODE: 'danger-full-access',
  DSH_TELEMETRY_DISABLED: '1',
  DEEPSEEK_API_KEY: 'sk-smoke-not-a-real-key',
};
const profilePatch = join(home, 'profiles', 'web', 'cordis.patch.yml');

// [1/2] profile init (same as loader-dump.mjs), then the device overlay into
// the user patch layer; the win32-only pwsh rows do not exist on Android.
spawnSync(process.execPath, [binJs, '--profile', 'web', '--dump-config'], {
  env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});
if (!existsSync(profilePatch)) {
  console.error('[boot] FAIL — profile init did not create the profile patch layer');
  process.exit(1);
}
writeFileSync(profilePatch, shipped + '\n- id: pwsh-sandbox\n  disabled: true\n');

// [2/2] real web boot, watching stdout+stderr for the ready line.
let output = '';
const child = spawn(process.execPath, [binJs, 'web', '--host', '127.0.0.1', '--port', String(port)], {
  env, stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', chunk => { output += chunk; });
child.stderr.on('data', chunk => { output += chunk; });
child.on('exit', (code, signal) => { output += `\n[boot] child exit code=${code} signal=${signal}\n`; });

const ready = /dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)/;
let url = null;
const deadline = Date.now() + readyMs;
while (Date.now() < deadline && !url) {
  url = output.match(ready)?.[1] ?? null;
  if (!url) await new Promise(resolve => setTimeout(resolve, 500));
}

const failures = [];
if (!url) {
  failures.push(`no ready line within ${readyMs}ms`);
} else {
  console.log(`[boot] ready at ${url.replace(/token=\S+/, 'token=…')} after ${Math.round((readyMs - (deadline - Date.now())) / 1000)}s`);
  try {
    // The ready url carries a one-shot token: the first GET answers 303 and
    // plants the session cookie, the cookie (not the token) opens the GUI.
    const res = await fetch(url, { redirect: 'manual' });
    console.log(`[boot] GET ready url -> ${res.status}`);
    if (![200, 303].includes(res.status)) failures.push(`GUI root answered ${res.status}`);
    const cookie = (res.headers.getSetCookie?.() ?? []).map(value => value.split(';')[0]).join('; ');
    if (res.status === 303) {
      const landing = await fetch(new URL('./', url), { redirect: 'manual', headers: cookie ? { cookie } : {} });
      console.log(`[boot] GET ./ with session cookie -> ${landing.status}`);
      if (landing.status !== 200) failures.push(`GUI landing answered ${landing.status}`);
    }
  } catch (error) {
    failures.push(`GUI probe failed: ${error?.message ?? error}`);
  }
}

// Port-plugin rows must be ACTIVE: upstream reports a failed fiber on stderr
// with the plugin name and keeps booting.
const lines = output.split('\n');
const pluginLines = lines.filter(line => /android-bridge-tools|dsh-vision-bridge/.test(line));
for (const line of pluginLines) console.log(`[boot] ${line.slice(0, 300)}`);
const badPattern = /ERR_MODULE_NOT_FOUND|INVALID_TOOL|defineTool\(|does not provide an export|Cannot find (package|module)|SyntaxError/;
for (const line of lines) if (badPattern.test(line)) failures.push(`boot log: ${line.slice(0, 300)}`);
if (pluginLines.length === 0) console.log('[boot] no bridge-tools/vision-bridge lines in the boot log (normal when plugins apply silently)');

// Windows/libuv aborts (UV_HANDLE_CLOSING assertion) when process.exit() runs
// while the child's pipe handles are still closing: tear the pipes down first
// and let the event loop drain instead of a hard exit.
child.kill();
child.stdout.destroy();
child.stderr.destroy();
await new Promise(resolve => { child.on('exit', resolve); setTimeout(resolve, 5000); });
try { rmSync(home, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }

for (const f of failures) console.error(`[boot] FAIL — ${f}`);
if (!failures.length) console.log('[boot] OK — real web boot reached ready with the port plugins applied');
process.exitCode = failures.length ? 1 : 0;
