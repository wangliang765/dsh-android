'use strict';
/*
 * PC smoke for @dsh-external/android-bridge-tools.
 *
 * Runs the plugin's apply() against a stub tool registry using the DEPLOYED
 * payload's real defineTool: the value-schema DSL compiles inside defineTool,
 * so an unsupported key (minimum/maxLength/root required/…) fails here instead
 * of at boot on the device. Each fixture Bridge payload is then checked against
 * the compiled output schema with the pipeline's own validator — the fixtures
 * ARE the wire contract the Java BridgeServer must answer with
 * (additionalProperties:false rejects any undeclared key).
 *
 * Usage: node assembly/bridge-tools-smoke.mjs
 */
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const payload = join(here, 'payload', 'dsh');
const toolsLib = join(payload, 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib');
const pluginEntry = join(payload, 'node_modules', '@dsh-external', 'android-bridge-tools', 'lib', 'index.js');

const { validateJsonSchemaValue, assertSupportedJsonSchema } = await import(pathToFileURL(join(toolsLib, 'types', 'json-schema.js')).href);
const plugin = await import(pathToFileURL(pluginEntry).href);

// Mirror every check the real ToolsService.register adds on top of defineTool
// (dsh-tools/lib/index.js): output shape, supported output schema, reserved
// name, and duplicates within one layer.
const registered = new Map();
const registry = {
  register(definition) {
    const { name, output } = definition;
    if (!output || typeof output !== 'object' || typeof output.render !== 'function'
      || (output.presentationMeta !== undefined && typeof output.presentationMeta !== 'function')) {
      throw new TypeError(`tool "${name}" must declare output { schema, render, presentationMeta? }`);
    }
    assertSupportedJsonSchema(output.schema);
    if (name === 'run_code') throw new Error(`tool name "${name}" is reserved`);
    if (registered.has(name)) throw new Error(`duplicate tool "${name}"`);
    registered.set(name, definition);
    return () => registered.delete(name);
  },
};
try {
  plugin.apply({ tools: registry });
} catch (error) {
  console.error(`[bridge-tools] FAIL — apply() threw: ${error?.stack ?? error}`);
  process.exit(1);
}

const failures = [];
const after = { package: 'com.android.settings', screenChanged: true };
const element = (over) => ({
  index: 0, text: '', desc: '', id: '', cls: 'View', bounds: [0, 0, 100, 100],
  click: false, long: false, edit: false, scroll: false, check: false, checked: false,
  focus: false, enabled: true, password: false, depth: 0, ...over,
});
const shot = 'shot-20261130-031500-123.png';

/** tool name -> [{ args, value }] fixtures; `reject: true` marks a payload that MUST fail validation. */
const fixtures = {
  android_ui_status: [
    { args: {}, value: { a11yEnabled: true, canScreenshot: true, canWriteSettings: false, shizukuInstalled: true, shizukuProbe: 'ok', shizukuProbeDetail: 'uid=2000(shell) gid=2000(shell)', shizukuProbeAt: 1760000000000, notificationListener: true, controlArmed: false, hints: ['open settings'] } },
    { args: {}, value: { a11yEnabled: false, canScreenshot: true, canWriteSettings: true, shizukuInstalled: false, shizukuProbe: 'never', controlArmed: false, hints: [] } },
  ],
  android_ui_tree: [
    {
      args: { maxElements: 80, contains: 'wlan' },
      value: {
        snapshotId: 3, foreground: { package: 'com.android.settings', activity: '.SubSettings' },
        screen: { width: 1260, height: 2720 }, count: 3, truncated: false,
        elements: [
          element({ cls: 'FrameLayout', bounds: [0, 0, 1260, 2720] }),
          element({ index: 12, text: '确定', desc: '确认', id: 'button1', cls: 'Button', bounds: [540, 1780, 720, 1900], click: true, depth: 3 }),
          element({ index: 13, text: '••••', cls: 'EditText', bounds: [100, 200, 900, 300], edit: true, focus: true, password: true, depth: 3 }),
        ],
      },
    },
    { args: {}, value: { snapshotId: 4, foreground: { package: 'x', activity: '' }, screen: { width: 1, height: 1 }, count: 0, truncated: true, elements: [] } },
  ],
  android_ui_click: [
    { args: { index: 12, snapshotId: 3 }, value: { performed: true, method: 'action', target: '[12] Button "确定"', after } },
    { args: { text: '返回', long: true, snapshotId: 3 }, value: { performed: true, method: 'gesture', target: '[7] TextView "返回"', after: { package: 'x', screenChanged: false } } },
    { args: { index: 2, snapshotId: 9 }, value: { performed: false, method: 'ancestor', target: '[2] TextView "静默"', after: { package: 'x', screenChanged: false } } },
    { reject: true, args: { index: 12 }, value: { performed: true, method: 'action', target: '[12] Button', after } },
  ],
  android_ui_set_text: [
    { args: { index: 4, text: 'hello' }, value: { performed: true, target: '[4] EditText', after } },
    { args: { index: 4, text: 'nope' }, value: { performed: false, target: '[4] EditText', after: { package: 'x', screenChanged: false } } },
  ],
  android_ui_scroll: [
    { args: { direction: 'down' }, value: { performed: true, method: 'action', after } },
    { args: { direction: 'left', index: 2 }, value: { performed: true, method: 'gesture', after } },
    { reject: true, args: { direction: 'sideways' }, value: { performed: true, method: 'action', after } },
  ],
  android_ui_gesture: [
    { args: { points: [{ x: 630, y: 2200 }, { x: 630, y: 900 }], durationMs: 300 }, value: { performed: true, durationMs: 300, after } },
    { reject: true, args: { points: [{ x: 1 }] }, value: { performed: true, durationMs: 300, after } },
  ],
  android_ui_key: [
    { args: { action: 'back' }, value: { performed: true, action: 'back', after } },
  ],
  android_ui_screenshot: [
    { args: { scale: 0.5 }, value: { path: `/data/data/dev.dsh.spike/files/workspace/screenshots/${shot}`, relativePath: `screenshots/${shot}`, width: 630, height: 1360, bytes: 812345, foregroundPackage: 'com.android.settings' } },
    { args: {}, value: { path: `/x/${shot}`, relativePath: `screenshots/${shot}`, width: 1, height: 1, bytes: 1, foregroundPackage: '' } },
  ],
  android_notification_wait: [
    { args: { package: 'com.example.exporter', contains: 'done', timeoutMs: 5000 }, value: { received: true, package: 'com.example.exporter', title: '导出完成', text: '已保存到 Download/out.zip', postTime: 1760000000000, waitedMs: 1234 } },
    { args: { package: 'com.example.exporter' }, value: { received: false, package: 'com.example.exporter', waitedMs: 20000 } },
    { reject: true, args: {}, value: { received: false, package: '', waitedMs: 1 } },
  ],
  android_media_control: [
    { args: { action: 'toggle' }, value: { controlled: true, package: 'com.spotify.music', action: 'toggle' } },
    { args: { action: 'next', package: 'com.google.android.apps.youtube.music' }, value: { controlled: true, package: 'com.google.android.apps.youtube.music', action: 'next' } },
    { reject: true, args: { action: 'rewind' }, value: { controlled: true, package: 'x', action: 'rewind' } },
  ],
  android_calendar_insert: [
    { args: { title: '评审', startMs: 1760000000000, allDay: false }, value: { opened: true, title: '评审', startMs: 1760000000000, endMs: 1760003600000, allDay: false } },
    { reject: true, args: { startMs: 1 }, value: { opened: true, title: '', startMs: 1, endMs: 2, allDay: false } },
  ],
  android_email_compose: [
    { args: { to: ['a@example.com'], subject: 'Hi' }, value: { opened: true, recipients: 1, subject: 'Hi' } },
    { args: { to: ['a@example.com'], cc: ['b@example.com'] }, value: { opened: true, recipients: 2 } },
  ],
  android_share_file: [
    { args: { path: 'picked/report.pdf' }, value: { shared: true, file: 'report.pdf', mimeType: 'application/pdf' } },
    { args: { path: 'picked/a.txt', packageName: 'com.tencent.mm' }, value: { shared: true, file: 'a.txt', mimeType: 'text/plain', packageName: 'com.tencent.mm' } },
  ],
  android_ui_editor_action: [
    { args: { kind: 'text', text: 'hello' }, value: { performed: true, kind: 'text', after } },
    { args: { kind: 'action', action: 'search' }, value: { performed: true, kind: 'action', action: 'search', after } },
    { reject: true, args: { kind: 'action', action: 'rewind' }, value: { performed: true, kind: 'action', action: 'rewind', after } },
  ],
  android_ui_wait: [
    { args: { type: 'foreground', package: 'com.android.settings', timeoutMs: 5000 }, value: { met: true, type: 'foreground', waitedMs: 321, polls: 3, foregroundPackage: 'com.android.settings', element: '', truncated: false } },
    { args: { type: 'appear', contains: 'WLAN', timeoutMs: 2000 }, value: { met: false, type: 'appear', waitedMs: 2001, polls: 9, foregroundPackage: 'com.android.settings', element: '', truncated: true } },
    { reject: true, args: { type: 'spin' }, value: { met: false, type: 'spin', waitedMs: 1, polls: 1, foregroundPackage: '', element: '', truncated: false } },
  ],
  android_workspace_pick: [
    { args: {}, value: { picked: true, handle: 'a1b2c3d4e5f6', displayName: 'Download', writable: true } },
    { args: {}, value: { picked: false, reason: 'cancelled' } },
  ],
  android_workspace_list: [
    { args: { handle: 'a1b2c3d4e5f6' }, value: { handle: 'a1b2c3d4e5f6', displayName: 'Download', writable: true, count: 1, entries: [{ name: 'in.txt', mimeType: 'text/plain', sizeBytes: 12, lastModified: 1760000000000, directory: false }] } },
  ],
  android_workspace_read: [
    { args: { handle: 'h', name: 'in.txt' }, value: { name: 'in.txt', mimeType: 'text/plain', sizeBytes: 12, text: 'hello world' } },
  ],
  android_workspace_write: [
    { args: { handle: 'h', name: 'out.txt', text: 'result' }, value: { written: true, name: 'out.txt', sizeBytes: 6, overwritten: false } },
    { args: { handle: 'h', name: 'out.txt', text: 'result2', overwrite: true }, value: { written: true, name: 'out.txt', sizeBytes: 7, overwritten: true } },
  ],
  android_shell: [
    { args: { command: 'id' }, value: { stdout: { text: 'uid=2000(shell) gid=2000(shell)\n', truncated: false }, stderr: { text: '', truncated: false }, exitCode: 0, timedOut: false, durationMs: 123 } },
    { args: { command: 'sleep 99', timeoutMs: 1000 }, value: { stdout: { text: '', truncated: false }, stderr: { text: 'killed', truncated: false }, exitCode: 137, timedOut: true, durationMs: 1004 } },
    { args: { command: 'dumpsys account' }, value: { stdout: { text: 'x'.repeat(1000), truncated: true, spillPath: '/data/data/dev.dsh.spike/files/workspace/shell/1.out' }, stderr: { text: '', truncated: false }, exitCode: 0, timedOut: false, durationMs: 5 } },
    { reject: true, args: { command: 'id' }, value: { stdout: { text: 'x', truncated: false }, stderr: { text: '', truncated: false }, exitCode: 0, timedOut: false, durationMs: 1, uid: 2000 } },
  ],
  android_pick_file: [
    { args: {}, value: { picked: false, reason: 'cancelled' } },
    { args: { mimeTypes: ['text/*'] }, value: { picked: true, path: 'picked/a.txt', displayName: 'a.txt', sizeBytes: 12, mimeType: 'text/plain' } },
    { reject: true, args: {}, value: { picked: true, path: 'picked/a.txt', displayName: 'a.txt', sizeBytes: 12, mimeType: 'text/plain', sourceUri: 'content://x' } },
  ],
};

console.log(`[bridge-tools] ${registered.size} tools registered: ${[...registered.keys()].join(', ')}`);

const expected = 37;
if (registered.size !== expected) failures.push(`expected ${expected} registered tools, got ${registered.size}`);
for (const name of Object.keys(fixtures)) {
  if (!registered.has(name)) failures.push(`tool not registered: ${name}`);
}

for (const [name, cases] of Object.entries(fixtures)) {
  const tool = registered.get(name);
  if (!tool) continue;
  for (const [i, fixture] of cases.entries()) {
    const tag = `${name}#${i}`;
    const argViolations = validateJsonSchemaValue(tool.parameters, fixture.args, 'args');
    if (argViolations.length) {
      if (fixture.reject) continue; // expected: the parameters schema refuses it
      failures.push(`${tag} args rejected: ${argViolations.join(' | ')}`); continue;
    }
    const violations = validateJsonSchemaValue(tool.output.schema, fixture.value, 'value');
    if (fixture.reject) {
      if (!violations.length) failures.push(`${tag} should be REJECTED by the output schema but passed`);
      continue;
    }
    if (violations.length) { failures.push(`${tag} output rejected: ${violations.join(' | ')}`); continue; }
    try {
      const content = tool.output.render(fixture.args, fixture.value);
      const text = content.map(block => block.text ?? '').join('\n');
      if (!content.length || !text.trim()) failures.push(`${tag} render produced no text`);
      if (process.env.SMOKE_VERBOSE) console.log(`--- ${tag}\n${text}`);
      const call = tool.presentCall ? tool.presentCall(fixture.args) : undefined;
      if (call && call.card !== 'generic' && call.card !== 'terminal') failures.push(`${tag} presentCall card ${call.card}`);
      if (tool.presentResult) {
        const meta = tool.output.presentationMeta ? tool.output.presentationMeta(fixture.args, fixture.value) : undefined;
        const view = tool.presentResult(fixture.args, { content, isError: false, meta });
        if (!view || view.card !== 'terminal') failures.push(`${tag} presentResult did not yield a terminal card`);
        else if (process.env.SMOKE_VERBOSE) console.log(`    presentResult: ${JSON.stringify(view)}`);
      }
    } catch (error) {
      failures.push(`${tag} render/present threw: ${error?.message ?? error}`);
    }
  }
}

for (const f of failures) console.error(`[bridge-tools] FAIL — ${f}`);
if (!failures.length) console.log(`[bridge-tools] OK — ${expected} tools compile; ${Object.values(fixtures).flat().length} fixtures behave as declared`);
process.exit(failures.length ? 1 : 0);
