'use strict';
/*
 * Drive the DEVICE's Web GUI over Chrome DevTools Protocol.
 *
 * Purpose: exercise the real UI against the real device runtime — the
 * acceptance path that RPC reverse-engineering could not reach (the gateway
 * serves RPC over its `connection` service, not plain HTTP POST).
 *
 * Usage: node assembly/cdp-gui.mjs <token> [--shot out.png] [--wait ms]
 */
const TOKEN = process.argv[2];
if (!TOKEN) { console.error('usage: node cdp-gui.mjs <token> [--shot out.png]'); process.exit(2); }
const shotIdx = process.argv.indexOf('--shot');
const shotPath = shotIdx > 0 ? process.argv[shotIdx + 1] : null;
const waitIdx = process.argv.indexOf('--wait');
const extraWait = waitIdx > 0 ? Number(process.argv[waitIdx + 1]) : 4000;

const HOST = 'http://127.0.0.1:18080';
const CDP = 'http://127.0.0.1:9222';

async function newTab(url) {
  const r = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  return r.json();
}

class Session {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; }
  static async attach(wsUrl) {
    // Node 24 ships a global WebSocket; no external dependency needed.
    const WS = globalThis.WebSocket;
    if (!WS) throw new Error('no WebSocket implementation (need Node >=22)');
    const ws = new WS(wsUrl);
    const s = new Session(ws);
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
      } else if (msg.method) {
        s.events.push(msg);
      }
    });
    return s;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.delete(id)) reject(new Error(`${method} timed out`)); }, 30000);
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

const { writeFileSync } = await import('node:fs');

const target = await newTab(`${HOST}/?token=${TOKEN}`);
console.log('[cdp] tab opened:', target.id);
const cdp = await Session.attach(target.webSocketDebuggerUrl);
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Console.enable');

// Collect console errors — a boot-time plugin failure surfaces here.
const consoleErrors = [];
cdp.ws.addEventListener?.('message', () => {});
const origPush = cdp.events.push.bind(cdp.events);
cdp.events.push = (e) => {
  if (e.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(e.params?.type)) {
    consoleErrors.push(`${e.params.type}: ${(e.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')}`);
  }
  if (e.method === 'Runtime.exceptionThrown') {
    consoleErrors.push(`exception: ${e.params?.exceptionDetails?.text} ${e.params?.exceptionDetails?.exception?.description ?? ''}`);
  }
  return origPush(e);
};

console.log('[cdp] waiting for the SPA to mount…');
await new Promise((r) => setTimeout(r, extraWait));

const probe = async (expr, label) => {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  const v = r.result?.value;
  console.log(`  ${label}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  return v;
};

console.log('\n=== GUI state ===');
await probe('document.title', 'title');
await probe('document.querySelectorAll("*").length', 'DOM nodes');
await probe(`document.body.innerText.slice(0,700)`, 'visible text (700 chars)');

console.log('\n=== session list rendered? ===');
await probe(`
  (() => {
    const t = document.body.innerText;
    const ids = [...t.matchAll(/session-[0-9a-f]{8}/g)].map(m => m[0]);
    return { count: new Set(ids).size, sample: [...new Set(ids)].slice(0,5) };
  })()
`, 'sessions in DOM');

console.log('\n=== console errors/warnings ===');
if (consoleErrors.length === 0) console.log('  (none)');
else consoleErrors.slice(0, 15).forEach((e) => console.log('  ' + e.slice(0, 220)));

if (shotPath) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
  console.log(`\n[cdp] screenshot -> ${shotPath}`);
  await probe('({w: innerWidth, h: innerHeight})', 'viewport');
}

cdp.close();
process.exit(0);
