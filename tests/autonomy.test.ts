// DOT_AUTONOMY=aucune : un simple agent. L'extension entière, avec un faux pi : rien ne part tout seul.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "dot-aucune-"));
Object.assign(process.env, { DOT_HOME: home, DOT_AUTONOMY: "aucune", DOT_TICK_MS: "50", DOT_INJECTION_DETECTOR: "none", DOT_VAULT: "http://127.0.0.1:1", PI_CODING_AGENT_DIR: join(home, "agent") });
mkdirSync(join(home, "memory"), { recursive: true });
mkdirSync(join(home, "inbox"), { recursive: true });
// Une tâche planifiée en retard, une veille à vérifier, un fichier dans la boîte.
const past = new Date(Date.now() - 60_000).toISOString();
writeFileSync(join(home, "memory", "schedules.json"), JSON.stringify([{ id: "s1", prompt: "le brief", nextRun: past, every: 60 }]));
writeFileSync(join(home, "memory", "watches.json"), JSON.stringify([{ id: "w1", prompt: "une page", command: "echo change > " + join(home, "veille-lancee"), every: 60, nextCheck: past }]));
const dropped = join(home, "inbox", "note.txt");
writeFileSync(dropped, "à regarder");
utimesSync(dropped, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));

const tools: string[] = [];
const commands: string[] = [];
const messages: any[] = [];
const handlers: Record<string, (...a: any[]) => any> = {};
const pi: any = new Proxy(
  {
    on: (name: string, fn: any) => (handlers[name] = fn),
    registerTool: (def: any) => tools.push(def.name),
    registerCommand: (name: string) => commands.push(name),
    sendMessage: (m: any) => messages.push(m),
    sendUserMessage: () => {},
    getAllTools: () => [],
    getActiveTools: () => [],
  },
  { get: (t: any, k) => (k in t ? t[k] : () => {}) },
);
// Ce que pi fournit à ses extensions (typebox…) : résolu depuis son propre dossier, comme il le fait.
const { registerHooks } = await import("node:module");
const PI = "file:///usr/local/lib/node_modules/@earendil-works/pi-coding-agent/package.json";
registerHooks({
  resolve(spec: string, context: any, next: any) {
    try {
      return next(spec, context);
    } catch (error) {
      if (/^[./]|^node:|^file:/.test(spec)) throw error;
      return next(spec, { ...context, parentURL: PI });
    }
  },
});
const src = process.env.DOT_SRC ?? "/src";
(await import(`${src}/extensions/dot/index.ts`)).default(pi);
const ctx = { isIdle: () => true, sessionManager: { getSessionFile: () => null }, ui: { notify() {} }, model: null };
await handlers.session_start?.({ reason: "startup" }, ctx);
await new Promise((r) => setTimeout(r, 2500));
after(() => handlers.session_shutdown?.({}, ctx));

test("ni schedule ni watch parmi ses outils, ni pause/resume parmi ses commandes", () => {
  assert.ok(tools.includes("remember") && tools.includes("objective"), "ses autres outils sont là");
  assert.ok(!tools.includes("schedule") && !tools.includes("watch"));
  assert.ok(!commands.includes("dot-pause") && !commands.includes("dot-resume"));
});

test("le battement ne lance rien : la tâche en retard et la veille restent en l'état, aucun événement", () => {
  const state = JSON.parse(readFileSync(join(home, "memory", "state.json"), "utf8"));
  assert.deepEqual(state.events ?? [], []);
  assert.ok(!state.running);
  assert.equal(JSON.parse(readFileSync(join(home, "memory", "schedules.json"), "utf8"))[0].nextRun, past);
  assert.equal(existsSync(join(home, "veille-lancee")), false, "la commande de la veille n'a pas tourné");
  assert.ok(!state.nextReview, "pas de revue programmée");
});

test("la boîte : montrée dans la conversation, sans run", () => {
  const shown = messages.find((m) => m.customType === "dot-boite");
  assert.ok(shown, "le fichier est montré");
  assert.match(shown.content, /« note\.txt »[\s\S]*à regarder/);
  assert.equal(existsSync(dropped), false, "rangé comme traité");
});
