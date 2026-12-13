// Proprioception : les limites du conteneur dans le prompt système (fixes), l'heure et l'état joints à
// chaque message de la personne (en fin de prompt, pour garder le cache du modèle).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "dot-corps-"));
const cgroup = join(home, "cgroup");
mkdirSync(cgroup, { recursive: true });
writeFileSync(join(cgroup, "cpu.max"), "400000 100000\n"); // 4 CPU
writeFileSync(join(cgroup, "memory.max"), String(8 * 2 ** 30));
writeFileSync(join(cgroup, "memory.current"), String(2 * 2 ** 30));
Object.assign(process.env, {
  DOT_HOME: home, DOT_CGROUP: cgroup, DOT_AUTONOMY: "prudent", DOT_TICK_MS: "60000", DOT_INJECTION_DETECTOR: "none", DOT_AUDIT: "off",
  DOT_VAULT: "http://127.0.0.1:1", DOT_NAME: "dot-test", DOT_GPU_DEVICES: join(home, "pas-de-gpu"), DOT_MODEL_INFO: JSON.stringify({ local: { place: "machine", description: "Mon serveur de modèles : décharge le modèle après 10 min sans requête." }, distant: { place: "internet" } }), PI_CODING_AGENT_DIR: join(home, "agent"), TZ: "Europe/Paris",
});
mkdirSync(join(home, "memory"), { recursive: true });
mkdirSync(join(home, "workspace"), { recursive: true });
const since = new Date(Date.now() - 3 * 60_000).toISOString();
const stateFile = join(home, "memory", "state.json");
const initial = {
  events: [{ id: "a", kind: "revue", text: "…" }, { id: "b", kind: "boîte", text: "…" }],
  paused: true, projectsMigrated: true, nextReview: "2099-01-01T00:00:00Z",
};
writeFileSync(stateFile, JSON.stringify(initial));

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
// Tous les gestionnaires d'un événement, dans l'ordre, comme pi (le dot en a plusieurs pour session_start).
const all: Record<string, ((...a: any[]) => any)[]> = {};
const handlers: Record<string, (...a: any[]) => any> = new Proxy({}, { get: (_t, name: string) => async (...a: any[]) => { let r; for (const fn of all[name] ?? []) r = (await fn(...a)) ?? r; return r; } });
const pi: any = new Proxy({ on: (name: string, fn: any) => (all[name] ??= []).push(fn), getAllTools: () => [], getActiveTools: () => [], getCommands: () => [] }, { get: (t: any, k) => (k in t ? t[k] : () => {}) });
const src = process.env.DOT_SRC ?? "/src";
(await import(`${src}/extensions/dot/index.ts`)).default(pi);
const { statusLine } = await import(`${src}/extensions/dot/body.ts`);
const ctx = { isIdle: () => true, sessionManager: { getSessionFile: () => null }, ui: { notify() {} }, model: { provider: "local", id: "le-modele" } };
await handlers.session_start({ reason: "startup" }, ctx);
// Un run en cours (posé après le démarrage, qui efface un run interrompu).
writeFileSync(stateFile, JSON.stringify({ ...initial, running: { label: "revue · Ton bilan des 7 derniers jours", since } }));
after(() => handlers.session_shutdown({}, ctx));

async function turn() {
  const event: any = { systemPromptOptions: { sections: {} } };
  const result = await handlers.before_agent_start(event);
  return { sections: event.systemPromptOptions.sections, result };
}

test("le prompt système dit les limites du conteneur et le modèle partagé, et ne change pas d'un tour à l'autre", async () => {
  const first = await turn();
  assert.match(first.sections.dot_body, /4 CPU, 8\.0 Go of memory/);
  assert.match(first.sections.dot_body, /local\/le-modele/);
  assert.match(first.sections.dot_body, /Europe\/Paris/);
  assert.match(first.sections.dot_body, /dot named dot-test/);
  assert.match(first.sections.dot_body, /No GPU/);
  assert.match(first.sections.dot_body, /on the person's own machine, outside your container/, "il sait où tourne son modèle");
  assert.match(first.sections.dot_body, /person's machine is not your container/, "sans relevé : il ne sait rien de la machine");
  assert.match(first.sections.dot_body, /describes this model server so: « Mon serveur de modèles : décharge/, "ce que la personne dit de son serveur");
  const second = await turn();
  assert.equal(second.sections.dot_body, first.sections.dot_body, "fixe : le cache du modèle reste valable");
});

test("la machine de la personne, relevée au démarrage, et son nom", async () => {
  const { hostSection } = await import(`${src}/extensions/dot/body.ts`);
  Object.assign(process.env, { DOT_HOST_OS: "Linux Exemple 1.0", DOT_HOST_RAM: "64 Go", DOT_HOST_GPUS: "Carte A (24 Go de VRAM);Carte B", DOT_HOST_LOCALE: "fr_FR.UTF-8", DOT_HOST_ACCOUNT: "jdoe" });
  try {
    const text = hostSection();
    assert.match(text, /host of your container .*Linux Exemple 1\.0; 64 Go of RAM; GPU: Carte A \(24 Go de VRAM\), Carte B; language setting fr_FR\.UTF-8/);
    assert.match(text, /none of its GPUs is in your container/);
    assert.match(text, /account is « jdoe »: maybe a login/);
    process.env.DOT_PERSON = "Camille";
    assert.match(hostSection(), /The person's name: Camille\./);
  } finally {
    for (const k of ["DOT_HOST_OS", "DOT_HOST_RAM", "DOT_HOST_GPUS", "DOT_HOST_LOCALE", "DOT_HOST_ACCOUNT", "DOT_PERSON"]) delete process.env[k];
  }
});

test("un autre modèle choisi en conversation : le corps dit le nouveau et où il tourne", async () => {
  await handlers.model_select({ model: { provider: "distant", id: "autre-modele" }, source: "set" });
  const { sections } = await turn();
  assert.match(sections.dot_body, /distant\/autre-modele/);
  assert.match(sections.dot_body, /remote service reached over the internet/);
  assert.match(sections.dot_budget, /distant\/autre-modele/);
  await handlers.model_select({ model: { provider: "local", id: "le-modele" }, source: "set" });
});

test("chaque message de la personne est suivi d'une ligne d'état cachée : l'heure, le run en cours, la file", async () => {
  const { result } = await turn();
  assert.equal(result.message.customType, "dot-etat");
  assert.equal(result.message.display, false, "la personne ne la voit pas");
  const line = result.message.content;
  assert.match(line, /^\[dot:état\] \w+\.? \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}/);
  assert.match(line, /un run tourne : revue · Ton bilan des 7 derniers jours \(depuis 3 min\)/);
  assert.match(line, /1 événement en file/, "l'événement en cours n'est pas compté deux fois");
  assert.match(line, /autonomie en pause/);
  assert.doesNotMatch(line, /mémoire|disque/, "rien à signaler : pas d'alerte");
});

test("une alerte quand la mémoire manque ; rien de plus quand tout est calme", () => {
  writeFileSync(join(cgroup, "memory.current"), String(7.5 * 2 ** 30));
  assert.match(statusLine({ events: [] }), /mémoire à 94 %/);
  assert.match(statusLine({ events: [] }, new Date(), 41.6), /contexte rempli à 42 %/);
  writeFileSync(join(cgroup, "memory.current"), String(1 * 2 ** 30));
  assert.match(statusLine({ events: [] }, new Date("2026-12-06T09:42:00Z")), /^\[dot:état\] dim\.? 06\/12\/2026 10:42$/);
});
