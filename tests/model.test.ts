// Un seul modèle pour tout le dot : celui choisi dans la conversation, les runs le prennent aussi.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "dot-modele-"));
const bin = join(home, "bin");
mkdirSync(bin, { recursive: true });
// Un faux pi : il note ses arguments et s'arrête.
writeFileSync(join(bin, "pi"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${join(home, "args")}\n`);
chmodSync(join(bin, "pi"), 0o755);
Object.assign(process.env, {
  DOT_HOME: home, DOT_AUTONOMY: "prudent", DOT_TICK_MS: "60000", DOT_INJECTION_DETECTOR: "none", DOT_VAULT: "http://127.0.0.1:1",
  PI_CODING_AGENT_DIR: join(home, "agent"), DOT_PROVIDER: "local", DOT_MODEL: "du-dot", PATH: `${bin}:${process.env.PATH}`,
});
mkdirSync(join(home, "memory"), { recursive: true });
mkdirSync(join(home, "workspace"), { recursive: true });
writeFileSync(join(home, "memory", "state.json"), JSON.stringify({ events: [], paused: true, projectsMigrated: true, nextReview: "2099-01-01T00:00:00Z", appliedModel: "du-dot" }));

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
const { runWorker } = await import(`${src}/extensions/dot/runs.ts`);
const ctx = { isIdle: () => true, sessionManager: { getSessionFile: () => null }, ui: { notify() {} }, model: { provider: "local", id: "du-dot" } };
await handlers.session_start?.({ reason: "startup" }, ctx);
after(() => handlers.session_shutdown?.({}, ctx));

const state = () => JSON.parse(readFileSync(join(home, "memory", "state.json"), "utf8"));
async function runArgs() {
  await runWorker("travail", { label: "essai", kind: "todo", session: "s" });
  const args = readFileSync(join(home, "args"), "utf8").split("\n");
  return { provider: args[args.indexOf("--provider") + 1], model: args[args.indexOf("--model") + 1] };
}

test("au démarrage, le modèle de la conversation est noté ; les runs le prennent", async () => {
  assert.deepEqual(state().model, { provider: "local", id: "du-dot" });
  assert.deepEqual(await runArgs(), { provider: "local", model: "du-dot" });
});

test("un modèle choisi dans la conversation (le menu de l'application) passe aux runs suivants", async () => {
  await handlers.model_select?.({ type: "model_select", model: { provider: "autre", id: "choisi" }, previousModel: ctx.model, source: "set" });
  assert.deepEqual(state().model, { provider: "autre", id: "choisi" });
  assert.deepEqual(await runArgs(), { provider: "autre", model: "choisi" });
});
