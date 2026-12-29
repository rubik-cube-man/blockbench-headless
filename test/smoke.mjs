// Runs inside the container (see smoke.sh). Speaks MCP over Streamable HTTP to the server:
// initialize, tools/list, create, edit and render a model, then send Bedrock files in as text,
// render them and take them back. It also checks that a render over the size limit is refused.
import assert from "node:assert/strict";
import { crc32, deflateSync, inflateSync } from "node:zlib";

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

const json = async (name, args) => JSON.parse((await call(name, args)).content[0].text);

/** Checks a render's size and that it shows something. */
function checkRender(render, size) {
  const png = Buffer.from(render.content.find((part) => part.type === "image").data, "base64");
  assert.equal(png.toString("latin1", 1, 4), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size]);
  const data = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  // An empty frame is one flat color, which leaves only a handful of different bytes.
  const distinct = new Set(inflateSync(Buffer.concat(data))).size;
  assert.ok(distinct > 16, `the render looks empty (${distinct} different byte values)`);
  console.log(`ok PNG ${size}x${size}, ${png.length} bytes, ${distinct} different byte values`);
}

/** A 16x16 PNG data URL with a colorful pattern. */
function texture() {
  const rows = Array.from({ length: 16 }, (_, y) => [0, ...Array.from({ length: 16 }, (_, x) => [x * 16, y * 16, 128]).flat()]);
  const chunk = (type, body) => {
    const content = Buffer.concat([Buffer.from(type), body]);
    const [length, checksum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(body.length);
    checksum.writeUInt32BE(crc32(content));
    return Buffer.concat([length, content, checksum]);
  };
  const header = Buffer.from([0, 0, 0, 16, 0, 0, 0, 16, 8, 2, 0, 0, 0]);
  const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from(rows.flat()))), chunk("IEND", Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString("base64")}`;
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

const { tools } = (await request("tools/list")).result;
console.log(`ok tools/list (${tools.length} tools)`);

const file = "smoke.bbmodel";
await call("bbmodel_create", { file, format: "bedrock", name: "smoke" });
await call("bbmodel_edit", { file, operations: [{ op: "add_cube", name: "cube", from: [-4, 0, -4], to: [4, 8, 4] }] });
checkRender(await call("bbmodel_render", { file, width: 256, height: 256 }), 256);

// The way an agent works on a repository that is not mounted here: everything goes in and out as text.
const uv = (u, v) => ({ uv: [u, v], uv_size: [8, 8] });
const geometry = {
  format_version: "1.12.0",
  "minecraft:geometry": [
    {
      description: { identifier: "geometry.lamp", texture_width: 16, texture_height: 16, visible_bounds_width: 2, visible_bounds_height: 2, visible_bounds_offset: [0, 1, 0] },
      bones: [
        { name: "base", pivot: [0, 0, 0], cubes: [{ origin: [-4, 0, -4], size: [8, 2, 8], uv: [0, 0] }] },
        {
          name: "head",
          parent: "base",
          pivot: [0, 2, 0],
          rotation: [0, 45, 0],
          cubes: [{ origin: [-3, 2, -3], size: [6, 9.3, 6], inflate: 0.5, uv: { north: uv(0, 0), east: uv(8, 0), south: uv(0, 8), west: uv(8, 8) } }],
          locators: { light: [0, 6, 0] },
        },
      ],
    },
  ],
};
const animation = { format_version: "1.8.0", animations: { "animation.lamp.sway": { loop: true, animation_length: 1, bones: { head: { rotation: { "0.0": [0, 0, 0], "0.5": [0, 0, 20] } } } } } };
const image = texture();
const lamp = "lamp.bbmodel";
const imported = await json("bbmodel_import_bedrock_geometry", { geometry: JSON.stringify(geometry), textures: [image], output: lamp });
assert.deepEqual([imported.skipped, imported.notes], [[], []]);
await json("bbmodel_import_bedrock_animation", { file: lamp, animation: JSON.stringify(animation) });
checkRender(await call("bbmodel_render", { file: lamp, width: 512, height: 512, clip: "animation.lamp.sway", time: 0.5 }), 512);
assert.deepEqual((await json("bbmodel_export_bedrock_geometry", { file: lamp, output: "lamp.geo.json", return_content: true })).geometry, geometry);
assert.deepEqual((await json("bbmodel_export_bedrock_animation", { file: lamp, output: "lamp.animation.json", return_content: true })).animation, animation);
assert.equal((await json("bbmodel_export_texture", { file: lamp, texture: imported.textures[0].uuid })).data_url, image);
console.log("ok geometry, animation and texture come back unchanged");

for (const [name, field] of [["bbmodel_render", "width"], ["bbmodel_contact_sheet", "size"]]) {
  const limit = tools.find((tool) => tool.name === name).inputSchema.properties[field].maximum;
  const { result } = await request("tools/call", { name, arguments: { file: lamp, [field]: limit + 1 } });
  assert.ok(result.isError && result.content[0].text.includes(`at most ${limit} px`), JSON.stringify(result.content));
  console.log(`ok ${name} refuses ${limit + 1} px`);
}

await fetch(`${base}/mcp`, { method: "DELETE", headers });
