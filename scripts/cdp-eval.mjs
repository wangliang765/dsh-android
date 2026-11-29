// Minimal CDP evaluate driver for the device WebView.
// Usage: node scripts/cdp-eval.mjs "<js expression>" [--port 9223]
// Connects to the first page of the forwarded DevTools socket, evaluates the
// expression, prints the returned value plus any console output captured
// during evaluation (useful for reading the GUI's own diagnostics).
import http from "node:http";

const args = process.argv.slice(2);
const port = args.includes("--port") ? args[args.indexOf("--port") + 1] : "9223";
const expression = args[0];
if (!expression) {
  console.error("usage: node cdp-eval.mjs \"<expression>\" [--port 9223]");
  process.exit(2);
}

const pages = await new Promise((resolve, reject) => {
  http.get(`http://127.0.0.1:${port}/json/list`, (res) => {
    let b = "";
    res.on("data", (c) => (b += c));
    res.on("end", () => resolve(JSON.parse(b)));
  }).on("error", reject);
});
const page = pages.find((p) => p.type === "page") ?? pages[0];
if (!page) { console.error("no page"); process.exit(1); }

const logs = [];
let seq = 0;
const pending = new Map();

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = (e) => reject(new Error("ws error")); });
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  else if (msg.method === "Runtime.consoleAPICalled") {
    logs.push(`[${msg.params.type}] ` + (msg.params.args || []).map(a => a.value ?? a.description ?? "").join(" ").slice(0, 400));
  } else if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params.exceptionDetails;
    logs.push("[exception] " + (d.text || "") + " " + ((d.exception && d.exception.description) || "").slice(0, 400));
  }
};
const send = (method, params = {}) => new Promise((resolve) => {
  const id = ++seq;
  pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method, params }));
});

await send("Runtime.enable");
await send("Page.enable");
const result = await send("Runtime.evaluate", {
  expression,
  returnByValue: true,
  awaitPromise: true,
  timeout: 15000,
});
if (result.result?.result?.value !== undefined) {
  console.log(typeof result.result.result.value === "string"
    ? result.result.result.value
    : JSON.stringify(result.result.result.value, null, 1));
}
if (result.result?.exceptionDetails) {
  console.log("EVAL EXCEPTION:", JSON.stringify(result.result.exceptionDetails).slice(0, 600));
}
for (const line of logs) console.log(line);
ws.close();
process.exit(0);
