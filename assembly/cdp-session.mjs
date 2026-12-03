'use strict';
/*
 * Device acceptance, part 2: open a PRE-UPGRADE session and confirm it renders
 * its history (the v0→v3 session-format migration read path).
 *
 * The sidebar labels old sessions by relative age ("24天"), so this selects the
 * oldest row rather than matching a date string.
 *
 * Usage: node assembly/cdp-session.mjs <token>
 */
const TOKEN = process.argv[2];
if (!TOKEN) { console.error('usage: node cdp-session.mjs <token>'); process.exit(2); }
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
        s.errors.push('EXC ' + (msg.params?.exceptionDetails?.exception?.description ?? ''));
      }
    });
    return s;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.delete(id)) reject(new Error(method + ' timeout')); }, 240000);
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
await new Promise((res) => setTimeout(res, 12000));

const log = (l, v) => console.log(`  ${l}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);

console.log('=== sidebar: locate pre-upgrade sessions (relative-age labels) ===');
const rows = await cdp.eval(`
  (() => {
    const out = [];
    for (const e of document.querySelectorAll('a,button,li,[role="button"],div')) {
      const t = (e.textContent || '').trim();
      if (!t || t.length > 120) continue;
      if (/^\\d+\\s*(天|小时|分钟|个月)/.test(t) || /\\d+\\s*天/.test(t)) out.push({ tag: e.tagName, text: t.slice(0, 80) });
    }
    // De-dup by text
    const seen = new Set(); const uniq = [];
    for (const o of out) { if (!seen.has(o.text)) { seen.add(o.text); uniq.push(o); } }
    return uniq.slice(0, 12);
  })()
`);
log('age-labelled rows', rows);

console.log('\n=== click the OLDEST row (largest age) ===');
const pick = await cdp.eval(`
  (() => {
    let best = null, bestAge = -1;
    for (const e of document.querySelectorAll('a,button,li,[role="button"],div')) {
      const t = (e.textContent || '').trim();
      const m = /(\\d+)\\s*天/.exec(t);
      if (!m || t.length > 120) continue;
      const age = Number(m[1]);
      if (age > bestAge) { bestAge = age; best = e; }
    }
    if (!best) return { ok: false };
    const txt = (best.textContent || '').trim().slice(0, 100);
    best.click();
    return { ok: true, age: bestAge, text: txt };
  })()
`);
log('clicked', pick);
await new Promise((res) => setTimeout(res, 9000));

console.log('\n=== opened session state (migration read path) ===');
const state = await cdp.eval(`
  (() => {
    const t = document.body.innerText;
    return {
      turns: (t.match(/(\\d+)\\s*轮/) || [])[1] ?? null,
      tokens: (t.match(/([\\d.]+K?)\\s*tok/i) || [])[1] ?? null,
      hasToolCards: /read_image|bash|glob|grep|写入|读取|工具/i.test(t),
      composerPresent: !!document.querySelector('textarea,[contenteditable="true"]'),
      // A migrated session renders its transcript, not an error page.
      errorish: /failed|invalid|错误|cannot|无法/i.test(t) && !/轮/.test(t),
      excerpt: t.split('\\n').filter(Boolean).slice(0, 18).join(' | '),
    };
  })()
`);
log('turns', state.turns);
log('tokens', state.tokens);
log('tool cards?', state.hasToolCards);
log('composer', state.composerPresent);
log('errorish', state.errorish);
log('excerpt', state.excerpt);

console.log('\n=== console errors ===');
if (!cdp.errors.length) console.log('  (none)');
else [...new Set(cdp.errors)].slice(0, 8).forEach((e) => console.log('  ' + e.slice(0, 220)));

cdp.close();
process.exit(0);
