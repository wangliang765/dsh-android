'use strict';
/*
 * Device acceptance via the running GUI (Chrome DevTools Protocol).
 *
 * Verifies the two acceptance items that need REAL device state:
 *   1. session compatibility — an on-device session created by the OLD port
 *      (pre-upgrade, session-format v0) must render AND accept a new turn,
 *      which exercises the v0→v1→v2→v3 migration on the write path.
 *   2. read_image — rc.2 changed attachment normalization, so the sharp shim's
 *      decode path must still produce pixels.
 *
 * Usage: node assembly/cdp-accept.mjs <token>
 */
const TOKEN = process.argv[2];
if (!TOKEN) { console.error('usage: node cdp-accept.mjs <token>'); process.exit(2); }

const CDP = 'http://127.0.0.1:9222';
const HOST = 'http://127.0.0.1:18080';

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.errors = []; }
  static async attach(url) {
    const ws = new globalThis.WebSocket(url);
    const s = new Cdp(ws);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });
    ws.addEventListener('message', (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id !== undefined && s.pending.has(msg.id)) {
        const { resolve, reject } = s.pending.get(msg.id);
        s.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params?.type)) {
        s.errors.push((msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' '));
      } else if (msg.method === 'Runtime.exceptionThrown') {
        s.errors.push('EXC ' + (msg.params?.exceptionDetails?.exception?.description ?? msg.params?.exceptionDetails?.text ?? ''));
      }
    });
    return s;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.delete(id)) reject(new Error(method + ' timeout')); }, 180000);
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed');
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

const r = await fetch(`${CDP}/json/new?${encodeURIComponent(`${HOST}/?token=${TOKEN}`)}`, { method: 'PUT' });
const tab = await r.json();
const cdp = await Cdp.attach(tab.webSocketDebuggerUrl);
await cdp.send('Runtime.enable');
await cdp.send('Page.enable');
console.log('[accept] tab', tab.id, '— waiting for SPA…');
await new Promise((res) => setTimeout(res, 12000));

const log = (l, v) => console.log(`  ${l}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);

/* ---- 1. session compatibility: an OLD session is present and opened ----- */
console.log('\n=== 1. session compatibility (pre-upgrade session) ===');
const sidebar = await cdp.eval(`
  (() => {
    const t = document.body.innerText;
    // Sidebar lists sessions; dates like 8月25日 mark pre-upgrade creations.
    const dates = [...t.matchAll(/\\d+月\\d+日\\s*\\d{1,2}:\\d{2}/g)].map(m => m[0]);
    return { dates: [...new Set(dates)].slice(0, 12), hasComposer: !!document.querySelector('textarea,[contenteditable="true"]') };
  })()
`);
log('session dates in sidebar', sidebar);

console.log('\n=== 2. open the oldest (pre-upgrade) session in the sidebar ===');
const clicked = await cdp.eval(`
  (() => {
    const nodes = [...document.querySelectorAll('a,button,li,div')]
      .filter(e => /\\d+月\\d+日/.test(e.textContent || '') && e.textContent.length < 200);
    if (!nodes.length) return { ok: false };
    // Deepest match = the list row itself.
    const row = nodes[nodes.length - 1];
    row.click();
    return { ok: true, text: (row.textContent || '').trim().slice(0, 120) };
  })()
`);
log('clicked row', clicked);
await new Promise((res) => setTimeout(res, 6000));

const opened = await cdp.eval(`
  (() => {
    const t = document.body.innerText;
    return {
      turnMarkers: [...t.matchAll(/(\\d+)\\s*轮/g)].map(m => m[1]).slice(0, 3),
      tokens: (t.match(/[\\d.]+K?\\s*tok/i) || [null])[0],
      hasComposer: !!document.querySelector('textarea,[contenteditable="true"]'),
      looksMigrated: /轮|tok/i.test(t),
    };
  })()
`);
log('opened session', opened);

/* ---- 3. write path: ask the model to read an image (exercises migration +
       the rc.2 attachment normalization + the sharp shim) ----------------- */
console.log('\n=== 3. new turn: read_image (rc.2 normalization + sharp shim) ===');
const typed = await cdp.eval(`
  (() => {
    const box = document.querySelector('textarea,[contenteditable="true"]');
    if (!box) return { ok: false, why: 'no composer' };
    box.focus();
    const msg = '请用 read_image 工具读取 /data/data/dev.dsh.spike/files/workspace 下任意一张 PNG 或 JPEG 图片，然后用一句话告诉我图片的宽高和大致内容。';
    if (box.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(box, msg);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      box.textContent = msg;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return { ok: true, len: msg.length };
  })()
`);
log('typed into composer', typed);

const sent = await cdp.eval(`
  (() => {
    const box = document.querySelector('textarea,[contenteditable="true"]');
    if (!box) return { ok: false };
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    return { ok: true };
  })()
`);
log('sent (Enter)', sent);

console.log('\n[accept] waiting up to 90s for the model turn…');
let final = null;
for (let i = 0; i < 18; i++) {
  await new Promise((res) => setTimeout(res, 5000));
  const t = await cdp.eval('document.body.innerText');
  if (/read_image|宽高|像素|图像|图片/i.test(t) && /\\d+\\s*[x×]\\s*\\d+/.test(t)) { final = t; break; }
  final = t;
}
const tail = (final || '').split('\n').filter(Boolean).slice(-22).join('\n');
console.log('\n--- last visible lines ---\n' + tail);

console.log('\n=== console errors/warnings ===');
if (!cdp.errors.length) console.log('  (none)');
else [...new Set(cdp.errors)].slice(0, 10).forEach((e) => console.log('  ' + e.slice(0, 240)));

cdp.close();
process.exit(0);
