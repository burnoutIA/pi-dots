// /eteindre et /allumer par Telegram, quand Telegram livre les messages en retard ou d'un coup.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "dot-telegram-"));
mkdirSync(join(home, "channel"), { recursive: true });
writeFileSync(join(home, "channel", "veilleur.json"), JSON.stringify({ t: new Date().toISOString() }));
const OWNER = 42;

// Un faux Telegram, derrière le faux coffre : les lots de messages à livrer, puis rien.
const batches: any[][] = [];
let failNext = 0;
const sent: string[] = [];
let nextId = 1;
const vault = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const method = String(req.url).split("/").pop();
    const ok = (result: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
    if (method === "sendMessage") {
      sent.push(JSON.parse(body).text);
      return ok({ message_id: nextId++ });
    }
    if (method !== "getUpdates") return ok(true);
    if (failNext > 0) {
      failNext--;
      return res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, description: "read ECONNRESET" }));
    }
    const batch = batches.shift();
    if (batch) return ok(batch);
    setTimeout(() => ok([]), 100);
  });
});
await new Promise<void>((r) => vault.listen(0, "127.0.0.1", () => r()));
Object.assign(process.env, {
  DOT_HOME: home,
  PI_CODING_AGENT_DIR: home,
  TELEGRAM_OWNER_ID: String(OWNER),
  TELEGRAM_BOT_TOKEN: "",
  DOT_VAULT: `http://127.0.0.1:${(vault.address() as any).port}`,
});

const { registerHooks } = await import("node:module");
const PI = "file:///usr/local/lib/node_modules/@earendil-works/pi-coding-agent/package.json";
registerHooks({ resolve(spec: string, context: any, next: any) { try { return next(spec, context); } catch (error) { if (/^[./]|^node:|^file:/.test(spec)) throw error; return next(spec, { ...context, parentURL: PI }); } } });
const src = process.env.DOT_SRC ?? "/src";
const { default: telegram } = await import(`${src}/extensions/dot-telegram/index.ts`);
const handlers: Record<string, Function[]> = {};
telegram({
  on: (name: string, fn: Function) => (handlers[name] ??= []).push(fn),
  registerTool() {},
  registerCommand() {},
  sendUserMessage() {},
} as any);
for (const fn of handlers.session_start ?? []) fn({}, { model: undefined, ui: { notify() {} } });
after(() => {
  for (const fn of handlers.session_shutdown ?? []) fn({}, {});
  vault.close();
});

let update = 1;
const msg = (text: string, agoSeconds = 0) => ({
  update_id: update++,
  message: { message_id: update, date: Math.floor(Date.now() / 1000) - agoSeconds, chat: { id: OWNER, type: "private" }, from: { id: OWNER }, text },
});
const power = join(home, "channel", "power.json");
async function deliver(batch: any[], replies: number) {
  const before = sent.length;
  batches.push(batch);
  for (let i = 0; i < 100 && (batches.length || sent.length < before + replies); i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 100));
  return sent.slice(before);
}

test("un /eteindre arrivé avec 47 minutes de retard n'éteint pas le dot", async () => {
  const replies = await deliver([msg("/eteindre", 47 * 60)], 1);
  assert.match(replies[0], /47 min de retard/);
  assert.equal(existsSync(power), false);
  assert.match(readFileSync(join(home, "logs", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8"), /"telegram.late","seconds":28\d\d/);
});

test("/eteindre puis /allumer dans le même lot : le dot reste allumé", async () => {
  const replies = await deliver([msg("/eteindre"), msg("/allumer")], 2);
  assert.match(replies[0], /Je m'éteins/);
  assert.match(replies[1], /J'annule l'extinction/);
  assert.equal(existsSync(power), false);
});

test("/eteindre seul : la demande va au veilleur ; un /allumer juste après l'annule encore", async () => {
  await deliver([msg("/eteindre")], 1);
  assert.equal(JSON.parse(readFileSync(power, "utf8")).action, "stop");
  const replies = await deliver([msg("/allumer")], 1);
  assert.match(replies[0], /J'annule l'extinction/);
  assert.equal(existsSync(power), false);
});

test("Telegram qui coupe : noté, puis son retour", async () => {
  failNext = 2;
  for (let i = 0; i < 400 && failNext; i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 6000)); // la reprise attend 5 s après une erreur
  const logs = readFileSync(join(home, "logs", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
  assert.match(logs, /"telegram.error".*ECONNRESET/);
  assert.match(logs, /"telegram.back".*"errors":2/);
});
