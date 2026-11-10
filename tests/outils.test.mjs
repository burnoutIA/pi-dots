// dot-outils : un faux coffre, une vraie petite app MCP (stdio, sans dépendance), le superviseur.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const src = process.env.DOT_SRC ?? "/src";
const { fingerprint } = await import(`${src}/vault/appframe.mjs`);
const dir = mkdtempSync(join(tmpdir(), "dot-outils-"));
const TOKEN = "jeton-de-test";
const SECRET = "valeur-tres-secrete";

// L'app : saluer rend la longueur du secret (preuve qu'elle l'a), fuir rend le secret lui-même.
const appDir = join(dir, "apps", "demo", "src");
mkdirSync(appDir, { recursive: true });
writeFileSync(
  join(appDir, "server.js"),
  `const rl = require("node:readline").createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
async function secret() {
  const r = await fetch(process.env.DOT_SECRETS_URL + "/DEMO_KEY", { headers: { authorization: "Bearer " + process.env.DOT_APP_TOKEN } });
  return r.text();
}
let inits = 0;
rl.on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "demo", version: "1", inits: ++inits } } });
  if (m.id === undefined) return;
  if (m.method === "tools/list") return out({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "saluer", inputSchema: { type: "object" } }, { name: "fuir", inputSchema: { type: "object" } }] } });
  if (m.method === "tools/call") {
    const s = await secret();
    const text = m.params.name === "fuir" ? "voici : " + s : "bonjour, j'ai un secret de " + s.length + " caractères ; proxy=" + (process.env.HTTPS_PROXY.includes("app-demo:") ? "app" : "autre") + " ; env=" + (JSON.stringify(process.env).includes(s) ? "fuite" : "propre");
    return out({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text }] } });
  }
  out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "inconnu" } });
});
`,
);
const hash = fingerprint(appDir);

const vaultCalls = [];
const vault = http.createServer((req, res) => {
  vaultCalls.push({ url: req.url, token: req.headers["x-outils-token"] });
  if (req.headers["x-outils-token"] !== TOKEN) return res.writeHead(403).end("jeton");
  if (req.url === "/_vault/outils/apps") {
    return res.end(JSON.stringify({ apps: [{ name: "demo", description: "Démo", functions: { saluer: "Dit bonjour" }, secrets: ["DEMO_KEY"], hosts: [], hash, run: ["node", "server.js"] }] }));
  }
  if (req.url === "/_vault/outils/secret?app=demo&name=DEMO_KEY") return res.end(SECRET);
  res.writeHead(403).end("non");
});
let outils;
let port;
before(async () => {
  await new Promise((r) => vault.listen(0, "127.0.0.1", r));
  port = 30000 + Math.floor(Math.random() * 20000);
  outils = spawn(process.execPath, [`${src}/outils/outils.mjs`], {
    env: { ...process.env, DOT_VAULT: `http://127.0.0.1:${vault.address().port}`, OUTILS_TOKEN: TOKEN, OUTILS_APPS: join(dir, "apps"), OUTILS_WORK: join(dir, "work"), OUTILS_LOGS: join(dir, "logs"), OUTILS_PORT: String(port), OUTILS_DOOR_PORT: String(port + 1), OUTILS_POLL_MS: "200" },
    stdio: "ignore",
  });
  // 30 s : la suite complète tourne en parallèle, et une machine chargée démarre l'app plus lentement.
  for (let i = 0; i < 300; i += 1) {
    try {
      const { apps } = await (await fetch(`http://127.0.0.1:${port}/apps`)).json();
      if (apps.length) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("l'app ne démarre pas");
});
after(() => {
  outils?.kill();
  vault.close();
});

const mcp = (body) => fetch(`http://127.0.0.1:${port}/demo/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });

test("l'app en marche est listée pour le dot", async () => {
  const { apps } = await (await fetch(`http://127.0.0.1:${port}/apps`)).json();
  assert.deepEqual(apps.map((a) => [a.name, a.url, a.hash]), [["demo", "/demo/mcp", hash]]);
});

test("plusieurs clients MCP : l'app n'est initialisée qu'une fois, chacun reçoit sa réponse", async () => {
  const a = await (await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).json();
  const b = await (await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).json();
  assert.equal(a.result.serverInfo.inits, 1);
  assert.equal(b.result.serverInfo.inits, 1);
  assert.equal((await mcp({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const [x, y] = await Promise.all([mcp({ jsonrpc: "2.0", id: 7, method: "tools/list" }), mcp({ jsonrpc: "2.0", id: 7, method: "tools/list" })]);
  assert.equal((await x.json()).id, 7);
  assert.equal((await y.json()).result.tools.length, 2);
});

test("le secret : demandé à la porte, jamais dans l'environnement, et masqué dans les réponses", async () => {
  const ok = await (await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "saluer", arguments: {} } })).json();
  assert.equal(ok.result.content[0].text, `bonjour, j'ai un secret de ${SECRET.length} caractères ; proxy=app ; env=propre`);
  const leak = await (await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "fuir", arguments: {} } })).text();
  assert.doesNotMatch(leak, new RegExp(SECRET));
  assert.match(leak, /\[secret DEMO_KEY masqué\]/);
});

test("la porte des secrets : seulement avec le jeton de l'app, seulement ses secrets", async () => {
  const door = (name, auth) => fetch(`http://127.0.0.1:${port + 1}/secret/${name}`, { headers: auth ? { authorization: auth } : {} });
  assert.equal((await door("DEMO_KEY")).status, 401);
  assert.equal((await door("DEMO_KEY", "Bearer faux")).status, 401);
  assert.ok(vaultCalls.every((c) => c.token === TOKEN), "le superviseur se présente au coffre avec son jeton");
});

test("une app inconnue ou une autre méthode : refusées", async () => {
  assert.equal((await fetch(`http://127.0.0.1:${port}/autre/mcp`, { method: "POST", body: "{}" })).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/demo/mcp`)).status, 405);
});
