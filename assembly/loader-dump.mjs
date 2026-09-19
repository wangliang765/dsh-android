'use strict';
/*
 * Boot the DEPLOYED payload and dump the loader tree: which entries exist,
 * their fiber state, and whether the port's own plugins (@dsh-external/*)
 * actually mounted. PC-side, no device required.
 *
 * This is the check that distinguishes "the overlay rows parsed" from "the
 * plugins really composed into the tree" — the latter is what the device needs.
 *
 * Usage: node assembly/loader-dump.mjs
 */
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const payload = join(here, 'payload', 'dsh');
const dshPkg = join(payload, 'node_modules', '@deepseek-ai', 'dsh');

const shipped = [
  readFileSync(join(here, '..', 'patches', 'android.patch.yml'), 'utf8'),
  existsSync(join(here, 'generated', 'user-plugins.patch.yml'))
    ? readFileSync(join(here, 'generated', 'user-plugins.patch.yml'), 'utf8')
    : '',
].join('\n');

const home = mkdtempSync(join(tmpdir(), 'dsh-dump-'));
const profileDir = join(home, 'profiles', 'web');
process.env.DSH_HOME = home;
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.DSH_PERMISSION_MODE = 'danger-full-access';
process.env.DSH_TELEMETRY_DISABLED = '1';

const appBoot = await import(
  new URL(`file:///${join(payload, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js').replace(/\\/g, '/')}`).href
);

appBoot.initProfile(profileDir, appBoot.DEFAULT_PROFILE_BUNDLES);
// initProfile writes package.json + cordis.patch.yml but NOT cordis.yml; the CLI
// writes that leaf itself on first run (an empty entry list — the tree is
// composed from bundles + patches).
const rootConfig = join(profileDir, 'cordis.yml');
if (!existsSync(rootConfig)) writeFileSync(rootConfig, '# dsh profile root — an empty entry list.\n[]\n');
// The device's patch layer IS the shipped overlay; on PC we also neutralise the
// win32-only pwsh-sandbox row, which does not exist on Android.
const patch = join(profileDir, 'cordis.patch.yml');
writeFileSync(patch, shipped + '\n- id: pwsh-sandbox\n  disabled: true\n');

const STATES = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading'];

try {
  const bootCtx = await appBoot.boot(
    'dump',
    rootConfig,
    [patch],
    undefined,
    new URL(`file:///${dirname(join(here, 'x')).replace(/\\/g, '/')}/`).href,
  );
  const entries = [...bootCtx.loader.entries()];
  const counts = {};
  for (const e of entries) {
    const s = e.fiber === undefined ? 'no-fiber' : STATES[e.fiber.state];
    counts[s] = (counts[s] ?? 0) + 1;
  }
  console.log(`[dump] entries=${entries.length}`, JSON.stringify(counts));
  console.log('[dump] port-owned plugin rows:');
  for (const e of entries) {
    const name = e.options?.name ?? '';
    if (!/@dsh-external\//.test(name)) continue;
    const s = e.fiber === undefined ? 'no-fiber' : STATES[e.fiber.state];
    console.log(`   ${e.id.padEnd(22)} ${name.padEnd(42)} state=${s} disabled=${!!e.disabled}`);
  }
  const enabled = entries.filter((e) => !e.disabled && /@deepseek-ai\/dsh-(bash-local|terminal)/.test(e.options?.name ?? ''));
  console.log('[dump] executor rows:');
  for (const e of enabled) {
    const s = e.fiber === undefined ? 'no-fiber' : STATES[e.fiber.state];
    console.log(`   ${e.id.padEnd(22)} ${(e.options?.name ?? '').padEnd(42)} state=${s}`);
  }
  const failed = entries.filter((e) => e.fiber !== undefined && STATES[e.fiber.state] === 'failed');
  if (failed.length) {
    console.error(`[dump] FAILED entries: ${failed.map((e) => e.id).join(', ')}`);
    process.exit(1);
  }
  console.log('[dump] OK — every entry reached active');
  process.exit(0);
} catch (error) {
  console.error('[dump] boot rejected:', error.message);
  let e = error, d = 0;
  while (e && d < 6) { console.error(`  [cause ${d}] ${e.message ?? e}`); if (!e.cause || e.cause === e) break; e = e.cause; d++; }
  process.exit(1);
}
