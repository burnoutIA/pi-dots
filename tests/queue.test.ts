// La file des runs : la personne d'abord (pas de run juste après un échange), et un événement parti
// très en retard commence par décider s'il a encore du sens.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "dot-file-"));
const bin = join(home, "bin");
mkdirSync(bin, { recursive: true });
// Un faux pi : il note ses arguments (le prompt est le dernier) et s'arrête.
writeFileSync(join(bin, "pi"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${join(home, "args")}\n`);
chmodSync(join(bin, "pi"), 0o755);
Object.assign(process.env, {
  DOT_HOME: home, DOT_AUTONOMY: "prudent", DOT_TICK_MS: "50", DOT_QUIET_MINUTES: "0.02", DOT_STALE_HOURS: "6",
  DOT_INJECTION_DETECTOR: "none", DOT_VAULT: "http://127.0.0.1:1", PI_CODING_AGENT_DIR: join(home, "agent"), PATH: `${bin}:${process.env.PATH}`,
});
mkdirSync(join(home, "memory"), { recursive: true });
mkdirSync(join(home, "workspace"), { recursive: true });
const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000).toISOString();
writeFileSync(join(home, "memory", "state.json"), JSON.stringify({
  events: [{ id: "bf", kind: "tâche", text: "[dot:tâche] …\nTâche planifiée bf :\nle rappel du Black Friday", queued: new Date().toISOString(), due: eightDaysAgo }],
  projectsMigrated: true, nextReview: "2099-01-01T00:00:00Z",
}));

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
const pi: any = new Proxy({ on: (name: string, fn: any) => (handlers[name] = fn), getAllTools: () => [], getActiveTools: () => [], getCommands: () => [] }, { get: (t: any, k) => (k in t ? t[k] : () => {}) });
const src = process.env.DOT_SRC ?? "/src";
(await import(`${src}/extensions/dot/index.ts`)).default(pi);
const { eventPrompt } = await import(`${src}/extensions/dot/prompts.ts`);
const ctx = { isIdle: () => true, sessionManager: { getSessionFile: () => null }, ui: { notify() {} }, model: null };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// La personne vient de parler : le battement attend DOT_QUIET_MINUTES (ici 1,2 s) avant un run.
await handlers.input?.({ text: "salut", source: "interactive" }, ctx);
await handlers.session_start?.({ reason: "startup" }, ctx);
after(() => handlers.session_shutdown?.({}, ctx));

test("pas de run juste après un échange avec la personne, puis la file reprend", async () => {
  await wait(600);
  assert.equal(existsSync(join(home, "args")), false, "la personne vient de parler : pas de run");
  for (let i = 0; i < 60 && !existsSync(join(home, "args")); i++) await wait(100);
  assert.ok(existsSync(join(home, "args")), "le calme revenu, le run part");
});

test("parti 8 jours en retard : le run décide d'abord s'il a encore du sens", () => {
  const prompt = readFileSync(join(home, "args"), "utf8");
  assert.match(prompt, /D'abord, une décision : ceci arrive avec 8 j de retard \(prévu le /);
  assert.match(prompt, /\[sans objet\]/);
  assert.match(prompt, /le rappel du Black Friday/);
});

test("à l'heure : pas d'étape de décision", () => {
  const prompt = eventPrompt({ id: "x", kind: "tâche", text: "[dot:tâche] …\nle brief" });
  assert.doesNotMatch(prompt, /décision|sans objet/);
  assert.match(prompt, /le brief/);
});
