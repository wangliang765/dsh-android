#!/usr/bin/env node
/*
 * e2e-drive: sends one prompt into the running DSH WebView on the phone over
 * CDP and waits for the assistant turn to finish, then prints the new part of
 * the transcript (the assistant's answer, tool calls included as rendered).
 *
 * Sending must use CDP's trusted input path (Input.insertText + a real mouse
 * click): the composer is a framework-controlled contenteditable and ignores
 * synthetic DOM edits/clicks. The send is confirmed by the composer clearing
 * and the prompt appearing as a user bubble.
 *
 * Prereq: adb forward tcp:9222 localabstract:webview_devtools_remote_<app pid>
 *
 * Usage:
 *   node assembly/e2e-drive.mjs "prompt text"
 * Env:
 *   CDP        default http://127.0.0.1:9222
 *   TIMEOUT_MS default 420000
 */
const CDP = process.env.CDP ?? 'http://127.0.0.1:9222';
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 420_000);
const PROMPT = process.argv.slice(2).join(' ').trim();
if (!PROMPT) {
  console.error('usage: node e2e-drive.mjs "prompt"');
  process.exit(2);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async attach(url) {
    const ws = new globalThis.WebSocket(url);
    const c = new Cdp(ws);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    ws.addEventListener('message', (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id !== undefined && c.pending.has(msg.id)) {
        const { resolve } = c.pending.get(msg.id);
        c.pending.delete(msg.id);
        resolve(msg);
      }
    });
    return c;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve) => {
      this.pending.set(id, { resolve });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const msg = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (msg.result?.exceptionDetails) {
      throw new Error(msg.result.exceptionDetails.exception?.description ?? 'eval failed');
    }
    return msg.result?.result?.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

const list = await (await fetch(`${CDP}/json/list`)).json();
const page = list.find(p => p.type === 'page' && String(p.url).includes('3080')) ?? list.find(p => p.type === 'page');
if (!page) { console.error('no page on the devtools endpoint'); process.exit(2); }
const cdp = await Cdp.attach(page.webSocketDebuggerUrl);
await cdp.send('Runtime.enable');

const COMPOSER_JS = "document.querySelector('[data-composer-input=\"true\"]') || document.querySelector('textarea,[contenteditable=\"true\"]')";
const composerText = () => cdp.eval(`(() => { const el = ${COMPOSER_JS}; return el ? (el.innerText || el.value || '') : null; })()`);
const doneCount = () => cdp.eval('(document.body.innerText.match(/已完成，用时/g) || []).length');
const promptCount = () => cdp.eval(`(document.body.innerText.split(${JSON.stringify(PROMPT)}).length - 1)`);

// Clear anything already in the composer, then type with trusted IME input.
await cdp.eval(`(() => { const el = ${COMPOSER_JS}; if (el) el.focus(); })()`);
await cdp.eval('document.execCommand("selectAll")');
for (const type of ['keyDown', 'keyUp']) {
  await cdp.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
}
await cdp.send('Input.insertText', { text: PROMPT });
const typed = await composerText();
if (!typed || !typed.includes(PROMPT.slice(0, 8))) {
  console.error('composer did not accept the text:', JSON.stringify(typed));
  cdp.close();
  process.exit(2);
}

// Click the real send button where it is on screen right now.
async function clickSend() {
  const rect = await cdp.eval(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || '').includes('发送消息'));
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
  })()`);
  if (!rect || rect.w <= 0) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  return true;
}
await clickSend();

const doneBefore = await doneCount();
let sent = false;
for (let i = 0; i < 10 && !sent; i++) {
  await sleep(500);
  const left = await composerText();
  const bubbles = await promptCount();
  // A sent prompt shows up as a transcript bubble (count >= 2: bubble + composer echo disappears)
  if ((!left || left.trim() === '') && bubbles >= 1) sent = true;
  if (!sent && i === 4) await clickSend(); // one retry with fresh geometry
}
if (!sent) {
  console.error('send did not register (composer still holds the text or no bubble appeared)');
  cdp.close();
  process.exit(2);
}
console.log('sent; waiting for the turn to finish…');

/** One-shot eval on a fresh connection: the WebView may reload or re-target mid-turn. */
async function evalOnce(expression) {
  const fresh = await (await fetch(`${CDP}/json/list`)).json();
  const target = fresh.find(p => p.type === 'page' && String(p.url).includes('3080')) ?? fresh.find(p => p.type === 'page');
  if (!target) throw new Error('no page target');
  const c = await Cdp.attach(target.webSocketDebuggerUrl);
  await c.send('Runtime.enable');
  try {
    return await c.eval(expression);
  } finally {
    c.close();
  }
}

const started = Date.now();
let lastTail = '';
let stable = 0;
let done = false;
while (Date.now() - started < TIMEOUT_MS) {
  await sleep(3000);
  let count;
  let tail;
  try {
    count = await evalOnce('(document.body.innerText.match(/已完成，用时/g) || []).length');
    tail = await evalOnce('document.body.innerText.slice(-600)');
  } catch (error) {
    console.log('poll reconnecting:', error.message);
    continue;
  }
  const waiting = tail.includes('等待回答');
  if (count > doneBefore) {
    if (tail === lastTail) {
      stable += 1;
      if (stable >= 2) { done = true; break; }
    } else {
      stable = 0;
      lastTail = tail;
    }
  } else {
    lastTail = tail;
  }
  if (waiting) {
    console.error('turn is waiting for an in-UI answer (ask_user_question); answer it in the UI and rerun the watcher');
  }
}

const elapsed = Date.now() - started;
const transcript = await evalOnce(`(() => {
  const t = document.body.innerText;
  const i = t.lastIndexOf(${JSON.stringify(PROMPT)});
  return i >= 0 ? t.slice(i) : t.slice(-6000);
})()`);
cdp.close();
console.log(`\n=== turn ${done ? 'finished' : 'TIMED OUT'} after ${(elapsed / 1000).toFixed(1)}s ===`);
console.log(transcript);
process.exit(done ? 0 : 1);