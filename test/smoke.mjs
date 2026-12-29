// Runs inside the container (see smoke.sh). Speaks MCP over Streamable HTTP to the server:
// initialize, tools/list, create and edit a model, then render it and check the PNG.
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";

const base = `http://127.0.0.1:${process.env.BB_PORT}`;
const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
let id = 0;

async function post(message) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  assert.ok(response.ok, `${message.method}: HTTP ${response.status} ${text}`);
  return { response, text };
}

async function request(method, params = {}) {
  const { response, text } = await post({ id: ++id, method, params });
  // A response is either plain JSON or a server-sent event stream.
  const messages = text.startsWith("{") ? [text] : text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6));
  const answer = messages.map((message) => JSON.parse(message)).find((message) => message.id === id);
  assert.ok(answer?.result, `${method}: ${text}`);
  return { response, result: answer.result };
}

async function call(name, args) {
  const started = performance.now();
  const { result } = await request("tools/call", { name, arguments: args });
  assert.ok(!result.isError, `${name}: ${JSON.stringify(result.content)}`);
  console.log(`ok ${name} (${Math.round(performance.now() - started)} ms)`);
  return result;
}

for (let attempt = 1; ; attempt++) {
  const healthy = await fetch(`${base}/healthz`).then((response) => response.ok, () => false);
  if (healthy) break;
  assert.ok(attempt < 60, "the server did not become healthy");
  await new Promise((resolve) => setTimeout(resolve, 500));
}
console.log("ok healthz");

const { response, result: server } = await request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "smoke-test", version: "1" },
});
headers["mcp-session-id"] = response.headers.get("mcp-session-id");
assert.ok(headers["mcp-session-id"], "initialize returned no session id");
await post({ method: "notifications/initialized" });
console.log(`ok initialize (${server.serverInfo.name} ${server.serverInfo.version})`);

const tools = (await request("tools/list")).result.tools.map((tool) => tool.name);
for (const name of ["bbmodel_create", "bbmodel_edit", "bbmodel_render"]) assert.ok(tools.includes(name), `${name} is missing`);
console.log(`ok tools/list (${tools.length} tools)`);

const file = "smoke.bbmodel";
await call("bbmodel_create", { file, format: "bedrock", name: "smoke" });
await call("bbmodel_edit", { file, operations: [{ op: "add_cube", name: "cube", from: [-4, 0, -4], to: [4, 8, 4] }] });
const render = await call("bbmodel_render", { file, width: 256, height: 256 });

const png = Buffer.from(render.content.find((part) => part.type === "image").data, "base64");
assert.equal(png.toString("latin1", 1, 4), "PNG");
assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [256, 256]);
const data = [];
for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
  if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
}
// An empty frame is one flat color, which leaves only a handful of different bytes.
const distinct = new Set(inflateSync(Buffer.concat(data))).size;
assert.ok(distinct > 16, `the render looks empty (${distinct} different byte values)`);
console.log(`ok PNG 256x256, ${png.length} bytes, ${distinct} different byte values`);

await fetch(`${base}/mcp`, { method: "DELETE", headers });
