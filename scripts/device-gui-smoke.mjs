#!/usr/bin/env node
// Device GUI smoke: drive the app's own WebView over its DevTools socket and
// assert the web GUI is usable there. This is the check the PC browser cannot
// give: a desktop browser renders the same payload at desktop width, while the
// phone runs it in a ~411px viewport where layout bugs (and app-side CSS
// overrides) live. Found the 0.1.5 mobile overlay hiding every settings
// section on 0.2.x.
//
// Requires the debug build (MainActivity enables WebView content debugging).
//
// Usage: node scripts/device-gui-smoke.mjs [--serial <id>] [--timeout <s>]
//            [--screenshot <out.png>] [--no-settings]
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import http from "node:http";

const PACKAGE = "dev.dsh.spike";
const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const serial = opt("--serial", null);
const timeoutMs = Number(opt("--timeout", "300")) * 1000;
const screenshot = opt("--screenshot", null);
const checkSettings = !args.includes("--no-settings");

function findAdb() {
  const candidates = [
    process.env.ADB,
    process.env.ANDROID_HOME && join(process.env.ANDROID_HOME, "platform-tools", process.env.ADB_EXE || "adb.exe"),
    "C:\\Android\\Sdk\\platform-tools\\adb.exe",
    "adb",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["version"], { stdio: "ignore" });
      return candidate;
    } catch { /* try the next one */ }
  }
  throw new Error("adb not found; set ANDROID_HOME or ADB");
}
const adbPath = findAdb();
const adb = (...argv) => execFileSync(adbPath, serial ? ["-s", serial, ...argv] : argv, { encoding: "utf8" }).trim();

if (!serial) {
  const devices = adb("devices").split("\n").slice(1).filter((line) => /\tdevice$/.test(line));
  if (devices.length !== 1) throw new Error(`expected exactly one device, saw ${devices.length}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const httpGetJson = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => {
    let body = "";
    res.on("data", (chunk) => (body += chunk));
    res.on("end", () => {
      try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
    });
  }).on("error", reject);
});

// 1. Resolve the running app's DevTools socket and forward it.
const pid = adb("shell", "pidof", PACKAGE);
if (!/^\d+$/.test(pid)) throw new Error(`${PACKAGE} is not running`);
const socketName = adb("shell", "cat", "/proc/net/unix").match(new RegExp(`webview_devtools_remote_${pid}`))?.[0];
if (!socketName) throw new Error(`no WebView DevTools socket for pid ${pid} (debug build?)`);
const port = 9300 + Math.floor(Math.random() * 500);
adb("forward", `tcp:${port}`, `localabstract:${socketName}`);
console.log(`devtools socket ${socketName} -> tcp:${port}`);

const failures = [];
let ws;
try {
  // 2. Wait for the GUI to actually render (buttons exist), then attach.
  const deadline = Date.now() + timeoutMs;
  let page = null;
  while (Date.now() < deadline) {
    const pages = await httpGetJson(`http://127.0.0.1:${port}/json/list`).catch(() => []);
    page = pages.find((p) => p.type === "page" && p.url.includes("127.0.0.1:3080"));
    if (page) break;
    await sleep(3000);
  }
  if (!page) throw new Error("WebView never navigated to the dsh web GUI");

  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error("devtools connect failed")); });
  let seq = 0;
  const pending = new Map();
  const consoleErrors = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
    else if (message.method === "Runtime.exceptionThrown") {
      const d = message.params.exceptionDetails;
      consoleErrors.push(`${d.text || ""} ${d.exception?.description || ""}`.slice(0, 300));
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (reply.result?.exceptionDetails) {
      throw new Error(`page eval failed: ${reply.result.exceptionDetails.text} ${reply.result.exceptionDetails.exception?.description || ""}`);
    }
    return reply.result.result.value;
  };
  await send("Runtime.enable");

  while (Date.now() < deadline && (await evaluate("document.querySelectorAll('button').length")) === 0) await sleep(2000);
  const title = await evaluate("document.title");
  const buttons = await evaluate("document.querySelectorAll('button').length");
  console.log(`GUI rendered: title="${title}" buttons=${buttons}`);
  if (buttons === 0) failures.push("GUI did not render (no buttons)");

  // 3. Settings: drawer -> account menu -> 设置; every section must be visible.
  if (checkSettings && buttons > 0) {
    await evaluate(`(() => {
      const drawer = [...document.querySelectorAll('[role=dialog]')][0];
      const open = drawer && [...drawer.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === '打开侧边栏');
      if (open) open.click();
    })()`);
    await sleep(600);
    const menuOpened = await evaluate(`(() => {
      const drawer = [...document.querySelectorAll('[role=dialog]')][0];
      const account = drawer && [...drawer.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === '账号菜单');
      if (!account) return false;
      account.click();
      return true;
    })()`);
    await sleep(600);
    const items = await evaluate(`[...document.querySelectorAll('[role=menuitem]')].map(i => i.textContent.trim())`);
    console.log(`account menu: ${JSON.stringify(items)}`);
    if (!items.includes("设置")) failures.push(`account menu has no 设置 entry (got ${items.join("/") || "nothing"})`);
    else {
      await evaluate(`[...document.querySelectorAll('[role=menuitem]')].find(i => i.textContent.trim() === '设置').click()`);
      await sleep(1200);
      const sections = await evaluate(`(() => {
        const dialog = [...document.querySelectorAll('[role=dialog]')].find(d => d.querySelector('[class*="navList"]'));
        if (!dialog) return null;
        return [...dialog.querySelectorAll('button[class*="navCell"]')].map(b => {
          const r = b.getBoundingClientRect();
          return { name: b.textContent.trim(), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top) };
        });
      })()`);
      if (!sections) failures.push("settings dialog did not open");
      else {
        console.log("settings sections:");
        for (const s of sections) console.log(`   ${s.name.padEnd(8)} ${s.w}x${s.h} @${s.x},${s.y}`);
        const invisible = sections.filter((s) => s.w === 0 || s.h === 0);
        if (invisible.length) failures.push(`hidden settings sections: ${invisible.map((s) => s.name).join(", ")}`);
        if (sections.length < 2) failures.push(`only ${sections.length} settings section(s)`);
      }
      const alerts = await evaluate(`[...document.querySelectorAll('[role=dialog] [role=alert]')].map(a => a.textContent.trim().slice(0, 160))`);
      for (const alert of alerts) console.log(`   alert: ${alert}`);
    }
  }

  // 4. Evidence for a human.
  if (screenshot) {
    writeFileSync(screenshot, execFileSync(adbPath, [...(serial ? ["-s", serial] : []), "exec-out", "screencap", "-p"]));
    console.log(`screenshot: ${screenshot} (${existsSync(screenshot) ? "written" : "MISSING"})`);
  }
  for (const error of consoleErrors.slice(0, 5)) console.log(`   page exception: ${error}`);
} finally {
  try { ws?.close(); } catch { /* not connected */ }
  try { adb("forward", "--remove", `tcp:${port}`); } catch { /* already gone */ }
}

if (failures.length) {
  for (const failure of failures) console.error(`FAIL — ${failure}`);
  process.exit(1);
}
console.log("GUI SMOKE OK");
