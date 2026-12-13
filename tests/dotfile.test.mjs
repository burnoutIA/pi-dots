// Le fichier d'un dot (<nom>.dot) : lecture, extraction pour le dot, copie vierge, garde-fous.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const src = process.env.DOT_SRC ?? "/src";
const lib = await import(`${src}/dotfile.mjs`);
const dir = mkdtempSync(join(tmpdir(), "dotfile-"));
const cli = (...args) => execFileSync(process.execPath, [`${src}/dotfile.mjs`, ...args], { encoding: "utf8" });

const sample = `---
name: travail
description: Mon assistant de travail.
---
# réglages
env:
  DOT_INTERFACE: rpc
  TELEGRAM_OWNER_ID: "42"
model:
  providers:
    local: { baseUrl: "http://dot-vault:8080/http/h:1/v1", apiKey: "{{MODEL_KEY}}" }
vault:
  secrets:
    MODEL_KEY: { value: sk-abc, hosts: [h:1] }
  allow: []
`;

test("un fichier .dot se lit : en-tête, env, model, vault", () => {
  const { meta, body } = lib.parse(sample);
  assert.equal(meta.name, "travail");
  assert.equal(body.toJS().env.DOT_INTERFACE, "rpc");
  assert.equal(lib.parse(sample).body.toJS().vault.secrets.MODEL_KEY.value, "sk-abc");
});

test("extract : le dot reçoit env et model, jamais le vault", () => {
  const f = join(dir, "travail.dot");
  writeFileSync(f, sample);
  lib.extract(f, join(dir, "run"));
  const env = readFileSync(join(dir, "run", "env"), "utf8");
  assert.match(env, /^DOT_INTERFACE=rpc$/m);
  assert.match(env, /^TELEGRAM_OWNER_ID=42$/m);
  const models = readFileSync(join(dir, "run", "models.json"), "utf8");
  const local = JSON.parse(models).providers.local;
  assert.equal(local.baseUrl, "http://dot-vault:8080/model/local", "le dot passe par la passerelle du coffre");
  assert.equal(local.apiKey, "dot-vault", "un leurre : ni la clé, ni son nom");
  assert.doesNotMatch(env + models, /sk-abc|MODEL_KEY|h:1/, "ni valeur, ni nom de secret, ni serveur réel");
  const info = JSON.parse(env.match(/^DOT_MODEL_INFO=(.*)$/m)[1]);
  assert.deepEqual(Object.keys(info.local), ["place"], "seulement où il tourne");
});

test("où tourne le modèle, sans son adresse : la machine, le réseau local ou internet", () => {
  const places = lib.modelPlaces({ providers: {
    a: { baseUrl: "http://host.docker.internal:8080/v1" }, b: { baseUrl: "http://192.168.1.20:8000/v1" },
    c: { baseUrl: "http://gpu-box:8000/v1" }, d: { baseUrl: "https://api.example.com/v1" }, e: { baseUrl: "http://127.0.0.1:11434/v1" },
  } });
  assert.deepEqual(places, { a: "machine", b: "reseau", c: "reseau", d: "internet", e: "machine" });
});

test("la description d'un fournisseur va au prompt du dot, pas à pi", () => {
  const model = { providers: { a: { baseUrl: "http://host.docker.internal:8080/v1", description: "Mon serveur :\n  charge les modèles à la demande." } } };
  assert.deepEqual(lib.modelInfo(model), { a: { place: "machine", description: "Mon serveur : charge les modèles à la demande." } });
  assert.equal(lib.dotModels(model).providers.a.description, undefined);
});

test("les fournisseurs vus du coffre : le vrai serveur et le nom de la clé, ancienne forme comprise", () => {
  assert.deepEqual(
    lib.modelProviders({ providers: {
      ancien: { baseUrl: "http://dot-vault:8080/http/host.docker.internal:4748/v1", apiKey: "{{MODEL_KEY}}" },
      nouveau: { baseUrl: "https://api.example.com/v1/", apiKey: "{{ CLE }}" },
      sans: { baseUrl: "http://h:1/v1" },
      litteral: { baseUrl: "http://h:2/v1", apiKey: "lm-studio" },
      integre: { models: [] },
    } }),
    {
      ancien: { upstream: "http://host.docker.internal:4748/v1", secret: "MODEL_KEY" },
      nouveau: { upstream: "https://api.example.com/v1", secret: "CLE" },
      sans: { upstream: "http://h:1/v1" },
      litteral: { upstream: "http://h:2/v1", key: "lm-studio" },
    },
  );
});

test("extract refuse un secret dans env ou une clé en clair dans model", () => {
  const leak = join(dir, "fuite.dot");
  writeFileSync(leak, sample.replace("DOT_INTERFACE: rpc", "OPENAI_API_KEY: sk-oups"));
  assert.throws(() => lib.extract(leak, join(dir, "run2")), /ressemblent à des secrets/);
  writeFileSync(leak, sample.replace("DOT_INTERFACE: rpc", "TELEGRAM_TOKEN: 123:abc"));
  assert.throws(() => lib.extract(leak, join(dir, "run2b")), /ressemblent à des secrets/);
  writeFileSync(leak, sample.replace("DOT_INTERFACE: rpc", "DOT_RUN_TOKENS: 3000000"));
  lib.extract(leak, join(dir, "run2c")); // un nombre de jetons n'est pas un secret
  writeFileSync(leak, sample.replace('apiKey: "{{MODEL_KEY}}"', 'apiKey: "sk-abcdefghijklmnopqrstuvwxyz"'));
  assert.throws(() => lib.extract(leak, join(dir, "run3")), /clé d'API en clair/);
});

test("un nom invalide est refusé", () => {
  assert.throws(() => lib.parse(sample.replace("name: travail", "name: Pas Bon")), /name invalide/);
});

test("new : un fichier modèle valide, sans écraser un fichier existant", () => {
  const f = join(dir, "neuf.dot");
  cli("new", f, "neuf", "Un", "dot", "neuf");
  const { meta } = lib.read(f);
  assert.equal(meta.name, "neuf");
  assert.equal(meta.description, "Un dot neuf");
  assert.throws(() => cli("new", f, "neuf"));
});

test("blank : copie vierge, autre nom, sans Telegram, commentaires et secrets gardés", () => {
  const from = join(dir, "source.dot");
  writeFileSync(from, sample);
  const to = join(dir, "copie.dot");
  cli("blank", from, to, "copie");
  const text = readFileSync(to, "utf8");
  const { meta, body } = lib.read(to);
  assert.equal(meta.name, "copie");
  assert.equal(body.toJS().env.TELEGRAM_OWNER_ID, "");
  assert.equal(body.toJS().vault.secrets.MODEL_KEY.value, "sk-abc");
  assert.match(text, /# réglages/);
});

test("onclic : présent dans un nouveau fichier, transmis à la machine (chat par défaut)", () => {
  const f = join(dir, "clic.dot");
  cli("new", f, "clic");
  assert.equal(lib.read(f).meta.onclic, "chat");
  lib.extract(f, join(dir, "run-clic"));
  assert.equal(JSON.parse(readFileSync(join(dir, "run-clic", "meta.json"), "utf8")).onclic, "chat");
  const g = join(dir, "sans.dot");
  writeFileSync(g, sample);
  lib.extract(g, join(dir, "run-sans"));
  assert.equal(JSON.parse(readFileSync(join(dir, "run-sans", "meta.json"), "utf8")).onclic, "chat");
});

test("prompt : un long texte dans l'en-tête, extrait pour le dot ; une ligne « --- » de trop est expliquée", () => {
  const long = sample.replace("description: Mon assistant de travail.\n", `description: Sophie.
prompt: |
  Tu es Sophie : chaleureuse, "posée".
  ---
  Règle : jamais de « mais ».
`);
  const f = join(dir, "prompt.dot");
  writeFileSync(f, long);
  const out = join(dir, "prompt-out");
  cli("extract", f, out);
  assert.equal(readFileSync(join(out, "prompt.md"), "utf8"), 'Tu es Sophie : chaleureuse, "posée".\n---\nRègle : jamais de « mais ».\n');
  cli("extract", join(dir, "neuf.dot"), out);
  assert.equal(readFileSync(join(out, "prompt.md"), "utf8"), "", "sans prompt, un fichier vide");
  const collé = sample.replace("description: Mon assistant de travail.\n", "description: Sophie.\nTa personnalité\n---\nRègles\n");
  assert.throws(() => lib.parse(collé), /en a 3 : une ligne « --- » de trop.*prompt: \|/);
  assert.throws(() => lib.parse(sample.replace("description: Mon assistant de travail.", "description: Sophie\nTa personnalité\nChaleureuse")), /prompt: \|/);
});

test("migrate : l'ancien format au format actuel, commentaires et secrets gardés ; une seconde fois, rien", () => {
  const old = `---
name: ancien
description: Un vieux dot.
---
# mes réglages
env:
  DOT_MODEL: m   # mon modèle
model:
  providers:
    local: { baseUrl: "http://dot-vault:8080/http/host.docker.internal:4748/v1", apiKey: "{{MODEL_KEY}}" }
    cloud: { baseUrl: "https://api.example.com/v1", apiKey: "{{CLOUD_KEY}}" }
vault:
  secrets:
    MODEL_KEY: { value: sk-abc, hosts: [ host.docker.internal:4748 ] } # la clé locale
    MAIL: { app: mail, value: "p:w", hosts: [ imap.example.com:993 ], readOnly: true }
  allow: [ example.org ]
`;
  const f = join(dir, "ancien.dot");
  writeFileSync(f, old);
  const out = cli("migrate", f);
  assert.match(out, /local\.baseUrl : le serveur directement \(http:\/\/host\.docker\.internal:4748\/v1\)/);
  assert.match(out, /MAIL : hosts et readOnly retirés/);
  assert.match(out, /DOT_AUTONOMY ajouté en commentaire/);
  const text = readFileSync(f, "utf8");
  assert.match(text, /# mes réglages/);
  assert.match(text, /DOT_MODEL: m +# mon modèle/);
  assert.match(text, /# la clé locale/);
  assert.match(text, /^\s+# DOT_AUTONOMY: prudent/m);
  assert.doesNotMatch(text, /hosts|readOnly|dot-vault/);
  const v = lib.readVault(f);
  assert.equal(v.secrets.MODEL_KEY.value, "sk-abc");
  assert.equal(v.secrets.MAIL.value, "p:w");
  assert.equal(v.secrets.MAIL.app, "mail");
  assert.deepEqual(v.allow, ["example.org"]);
  assert.equal(lib.modelProviders(lib.readModel(f)).cloud.upstream, "https://api.example.com/v1");
  assert.equal(readFileSync(join(dir, ".ancien.dot.avant-migration"), "utf8"), old, "l'ancien est gardé");
  assert.equal(cli("migrate", f), "", "déjà au format actuel");
  cli("new", join(dir, "neuf2.dot"), "neuf2");
  assert.equal(cli("migrate", join(dir, "neuf2.dot")), "", "un dot neuf est déjà au format actuel");
});

test("blank : la copie sort au format actuel, sans sauvegarde", () => {
  const from = join(dir, "vieux-src.dot");
  writeFileSync(from, sample);
  cli("blank", from, join(dir, "vieux-copie.dot"), "vieux-copie");
  const text = readFileSync(join(dir, "vieux-copie.dot"), "utf8");
  assert.doesNotMatch(text, /hosts|dot-vault:8080\/http/);
  assert.equal(lib.readVault(join(dir, "vieux-copie.dot")).secrets.MODEL_KEY.value, "sk-abc");
  assert.throws(() => readFileSync(join(dir, ".vieux-copie.dot.avant-migration")));
});

test("set : un réglage de env changé, son commentaire et le reste gardés ; pas de secret", () => {
  const f = join(dir, "regle.dot");
  writeFileSync(f, sample.replace("  DOT_INTERFACE: rpc", "  DOT_INTERFACE: tui   # tui ou rpc"));
  cli("set", f, "DOT_INTERFACE", "rpc");
  cli("set", f, "DOT_AUTONOMY", "aucune");
  const text = readFileSync(f, "utf8");
  assert.match(text, /DOT_INTERFACE: rpc +# tui ou rpc/);
  assert.match(text, /# réglages/);
  assert.equal(lib.read(f).body.toJS().env.DOT_AUTONOMY, "aucune");
  assert.equal(lib.readVault(f).secrets.MODEL_KEY.value, "sk-abc");
  assert.throws(() => cli("set", f, "OPENAI_API_KEY", "sk-x"), /ressemble à un secret/);
  assert.throws(() => cli("set", f, "pas-bon", "x"), /réglage invalide/);
});
