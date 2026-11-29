#!/usr/bin/env node
// One-shot CDP evaluate against the running app's WebView, self-contained:
// resolves the DevTools socket, forwards, evaluates, cleans up.
// Usage: node scripts/cdp-device.mjs "<expression>" [--serial <id>]
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import http from "node:http";

const args = process.argv.slice(2);
const expression = args[0];
const serial = args.includes("--serial") ? args[args.indexOf("--serial") + 1] : null;
if (!expression) { console.error("usage: node cdp-device.mjs \"<expr>\" [--serial id]"); process.exit(2); }

const adbCandidates = [
  process.env.ADB,
  process.env.ANDROID_HOME && join(process.env.ANDROID_HOME, "platform-tools", "adb.exe"),
  "C:\\Android\\Sdk\\platform-tools\\adb.exe",
  "adb",
].filter(Boolean);
let adbPath = null;
for (const candidate of adbCandidates) {
  try { execFileSync(candidate, ["version"], { stdio: "ignore" }); adbPath = candidate; break; } catch { /* next */ }
}
if (!adbPath) throw new Error("adb not found");
const adb = (...argv) => execFileSync(adbPath, serial ? ["-s", serial, ...argv] : argv, { encoding: "utf8" }).trim();

const pid = adb("shell", "pidof", "dev.dsh.spike");
if (!/^\d+$/.test(pid)) throw new Error("app not running");
const socket = adb("shell", "cat", "/proc/net/unix").match(new RegExp(`webview_devtools_remote_${pid}`))?.[0];
if (!socket) throw new Error("no devtools socket");
const port = 9700 + Math.floor(Math.random() * 250);
adb("forward", `tcp:${port}`, `localabstract:${socket}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const httpGetJson = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(JSON.parse(b))); }).on("error", reject);
});

try {
  let page = null;
  for (let i = 0; i < 10 && !page; i++) {
    const pages = await httpGetJson(`http://127.0.0.1:${port}/json/list`).catch(() => []);
    page = pages.find((p) => p.type === "page" && p.url.includes("127.0.0.1:3080"));
    if (!page) await sleep(1000);
  }
  if (!page) throw new Error("GUI page not found");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error("devtools connect failed")); });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, timeout: 20000 });
  if (reply.result?.exceptionDetails) {
    console.log("EVAL EXCEPTION:", (reply.result.exceptionDetails.exception?.description || reply.result.exceptionDetails.text || "").slice(0, 500));
  } else {
    const value = reply.result?.result?.value;
    console.log(typeof value === "string" ? value : JSON.stringify(value, null, 1));
  }
  ws.close();
} finally {
  try { adb("forward", "--remove", `tcp:${port}`); } catch { /* best effort */ }
}
