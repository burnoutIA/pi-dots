// « Au démarrage » : les tâches et les veilles marquées on_start partent quand le dot démarre, une fois.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "dot-demarrage-"));
Object.assign(process.env, { DOT_HOME: home, DOT_AUTONOMY: "prudent", DOT_TICK_MS: "50", DOT_INJECTION_DETECTOR: "none", DOT_VAULT: "http://127.0.0.1:1", PI_CODING_AGENT_DIR: join(home, "agent") });
mkdirSync(join(home, "memory"), { recursive: true });
mkdirSync(join(home, "workspace"), { recursive: true }); // là où tournent les commandes des veilles
// En pause : les événements s'accumulent sans lancer de run, on peut les compter.
writeFileSync(join(home, "memory", "state.json"), JSON.stringify({ events: [{ id: "x", kind: "tâche", text: "[dot:tâche] …\nTâche planifiée en-file (au démarrage du dot) :\ndéjà en attente" }], paused: true, projectsMigrated: true, nextReview: "2099-01-01T00:00:00Z" }));
const past = new Date(Date.now() - 3600_000).toISOString();
const future = new Date(Date.now() + 3600_000).toISOString();
writeFileSync(join(home, "memory", "schedules.json"), JSON.stringify([
  { id: "seul", prompt: "au démarrage seulement", onStart: true, nextRun: "" },
  { id: "brief", prompt: "le brief", at: "07:00", onStart: true, nextRun: past }, // manqué pendant l'arrêt, et au démarrage : une fois
  { id: "plus-tard", prompt: "pas encore", every: 60, nextRun: future },
  { id: "recente", prompt: "lancée il y a 10 min", onStart: true, nextRun: "", lastRun: new Date(Date.now() - 600_000).toISOString() },
  { id: "en-file", prompt: "déjà en attente", onStart: true, nextRun: "" },
]));
writeFileSync(join(home, "memory", "watches.json"), JSON.stringify([
  { id: "w", prompt: "une page", command: `echo x > ${join(home, "veille-lancee")}`, every: 60, onStart: true, nextCheck: future },
  { id: "w2", prompt: "une autre", command: `echo x > ${join(home, "autre-veille")}`, every: 60, nextCheck: future },
]));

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
const handlers: Record<string, (...a: any[]) => any> = {};
const pi: any = new Proxy({ on: (name: string, fn: any) => (handlers[name] = fn), getAllTools: () => [], getActiveTools: () => [] }, { get: (t: any, k) => (k in t ? t[k] : () => {}) });
const src = process.env.DOT_SRC ?? "/src";
(await import(`${src}/extensions/dot/index.ts`)).default(pi);
const ctx = { isIdle: () => true, sessionManager: { getSessionFile: () => null }, ui: { notify() {} }, model: null };
await handlers.session_start?.({ reason: "startup" }, ctx);
await new Promise((r) => setTimeout(r, 1500));
after(() => handlers.session_shutdown?.({}, ctx));
const events = () => JSON.parse(readFileSync(join(home, "memory", "state.json"), "utf8")).events as any[];
const schedules = () => JSON.parse(readFileSync(join(home, "memory", "schedules.json"), "utf8")) as any[];

test("les tâches « au démarrage » partent ; la tâche manquée et au démarrage, une seule fois", () => {
  const texts = events().map((e) => e.text);
  assert.equal(texts.filter((t) => /Tâche planifiée seul \(au démarrage du dot\)/.test(t)).length, 1);
  assert.equal(texts.filter((t) => /Tâche planifiée brief/.test(t)).length, 1, "pas de double brief");
  assert.ok(!texts.some((t) => /plus-tard/.test(t)));
  assert.ok(!texts.some((t) => /recente/.test(t)), "lancée il y a 10 min : pas de nouveau");
  assert.equal(texts.filter((t) => /Tâche planifiée en-file /.test(t)).length, 1, "déjà en attente : pas en double");
  const brief = schedules().find((s) => s.id === "brief");
  assert.ok(new Date(brief.nextRun) > new Date(), "son échéance passe à demain 7 h");
  assert.equal(schedules().find((s) => s.id === "seul").nextRun, "", "toujours là, sans échéance");
});

test("la veille « au démarrage » est vérifiée tout de suite, les autres à leur heure", () => {
  assert.equal(existsSync(join(home, "veille-lancee")), true);
  assert.equal(existsSync(join(home, "autre-veille")), false);
});

test("un rechargement ou /new ne relance rien", async () => {
  const before = events().length;
  await handlers.session_start?.({ reason: "new" }, ctx);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(events().length, before);
});
