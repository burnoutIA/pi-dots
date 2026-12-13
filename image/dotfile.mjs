// Le fichier d'un dot : <nom>.dot, en YAML.
//
//   ---
//   name: travail
//   description: Ce que fait ce dot, en une ou deux phrases.
//   onclic: chat      (double-clic : le dot est lancé, puis chat = la conversation ; none = rien de plus)
//   prompt: |         (facultatif : qui est le dot, son ton, ses règles ; ajouté à son prompt système)
//     Tu es …         (un bloc indenté : tout y passe, deux-points, guillemets, lignes « --- »)
//   ---
//   env:     ses réglages (variables d'environnement du dot)
//   model:   ses providers pour pi (l'ancien models.json)
//   vault:   ses secrets (lus et écrits par le coffre seul)
//
// Ce module sert au coffre (lire et mettre à jour `vault` en gardant les commentaires) et à la
// machine (extraire `env` et `model` pour le dot, qui ne voit jamais ce fichier).
//
//   node dotfile.mjs extract <fichier.dot> <dossier>   → env, models.json, meta.json
//   node dotfile.mjs secret <fichier.dot> NOM           → la valeur d'un secret (pour le veilleur)
//   node dotfile.mjs new <fichier.dot> <nom> [description]
//   node dotfile.mjs blank <source.dot> <cible.dot> <nom>   → copie vierge : autre nom, sans Telegram
//   node dotfile.mjs migrate <fichier.dot>             → au format actuel (voir migrate)
//   node dotfile.mjs set <fichier.dot> CLE valeur       → un réglage de env (commentaires gardés)
//   node dotfile.mjs convert <.env> <models.json> <vault.json> <cible.dot> <nom>   → ancien format

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";

const require = createRequire(process.env.DOT_NODE_MODULES ?? "/usr/local/lib/node_modules/");
const YAML = require("yaml");

const NAME = /^[a-z][a-z0-9-]{0,30}$/;
// Ce qui ne doit jamais être dans env : le dot le verrait. « TOKENS » au pluriel est un nombre de
// jetons (DOT_RUN_TOKENS), pas un jeton d'accès.
const SECRET_LIKE = /(API_KEY|TOKEN(?!S)|SECRET|PASSWORD)/;

export function parse(text) {
  const docs = YAML.parseAllDocuments(text);
  // Le piège d'un long texte collé dans l'en-tête : ses lignes « --- » coupent le fichier en morceaux.
  if (docs.length > 2) throw new Error(`un fichier .dot a deux parties, celui-ci en a ${docs.length} : une ligne « --- » de trop (souvent dans un long texte collé). Un long texte va dans prompt: |, chaque ligne indentée de deux espaces`);
  if (docs.length !== 2) throw new Error("un fichier .dot a deux parties : l'en-tête (name, description) puis env, model, vault");
  for (const d of docs) if (d.errors.length) throw new Error(`YAML invalide : ${d.errors[0].message.split("\n")[0]}${d === docs[0] ? " (un long texte va dans prompt: |, chaque ligne indentée de deux espaces ; une description qui contient « : » se met entre guillemets)" : ""}`);
  const meta = docs[0].toJS() ?? {};
  if (meta.prompt != null && typeof meta.prompt !== "string") throw new Error("prompt : un texte attendu (prompt: |, puis le texte, chaque ligne indentée de deux espaces)");
  if (!NAME.test(String(meta.name ?? ""))) throw new Error(`name invalide : « ${meta.name} » (minuscules, chiffres et tirets)`);
  return { meta, body: docs[1] };
}

export const read = (file) => parse(readFileSync(file, "utf8"));

function serialize(head, body) {
  // Un document relu garde son marqueur « --- » : on ne le répète pas.
  return `---\n${YAML.stringify(head, { lineWidth: 0 }).trimEnd()}\n---\n${body.toString({ lineWidth: 0 }).replace(/^---\n/, "")}`;
}

// Le coffre : son nœud vault, en objet.
export function readVault(file) {
  const vault = read(file).body.toJS()?.vault ?? {};
  return { secrets: vault.secrets ?? {}, allow: vault.allow ?? [], _pending: vault._pending };
}

// Le coffre n'écrit que ce qu'il change : les secrets nommés dans `secrets`, et sa demande en cours
// (`pending`, null pour l'effacer). Il ne retire jamais un secret, ne touche ni à `allow` ni au reste
// du fichier : ce que la personne a écrit à la main pendant ce temps est gardé, commentaires compris.
export function patchVault(file, { secrets = {}, pending, comments = {} } = {}) {
  const text = readFileSync(file, "utf8");
  // Un fichier mal formé (la personne est peut-être en train de l'écrire) n'est jamais réécrit.
  const { body } = parse(text);
  const current = body.toJS()?.vault?.secrets ?? {};
  for (const [name, secret] of Object.entries(secrets)) {
    if (JSON.stringify(current[name]) === JSON.stringify(secret)) continue;
    const node = body.createNode(secret, { flow: true });
    // Un commentaire en bout de ligne : ce qu'il faut y mettre, pour la personne.
    if (comments[name]) node.comment = ` ${String(comments[name]).replace(/\s+/g, " ")}`;
    body.setIn(["vault", "secrets", name], node);
  }
  if (pending) body.setIn(["vault", "_pending"], pending);
  else if (pending === null && body.hasIn(["vault", "_pending"])) body.deleteIn(["vault", "_pending"]);
  // L'en-tête est recopié tel quel (de la première ligne --- à la seconde).
  const head = /^---\n[\s\S]*?\n---\n/.exec(text)?.[0] ?? "---\n---\n";
  const out = head + body.toString({ lineWidth: 0 }).replace(/^---\n/, "");
  // En place : le fichier garde son propriétaire et ses droits (lisible par la personne seule).
  writeFileSync(file, out);
}

// --- Les fournisseurs du modèle, vus du coffre et vus du dot ---------------------------------------
//
// Le .dot dit où est le modèle (baseUrl) et quelle clé lui donner (apiKey : "{{NOM}}" d'un secret du
// vault, ou rien). Le dot ne reçoit ni l'un ni l'autre : il appelle la passerelle du coffre,
// http://dot-vault:8080/model/<fournisseur>/…, qui envoie l'appel au bon serveur avec la clé.

const OLD_RELAY = /^https?:\/\/dot-vault(?::\d+)?\/(https?)\/(.+)$/i;
const KEY_NAME = /^\{\{\s*([A-Z][A-Z0-9_]*)\s*\}\}$/;

export function readModel(file) {
  return read(file).body.toJS()?.model ?? {};
}

// Pour le coffre : fournisseur → { upstream, secret (nom), key (valeur littérale, sans secret) }.
export function modelProviders(model) {
  const out = {};
  for (const [name, p] of Object.entries(model?.providers ?? {})) {
    if (!p?.baseUrl) continue;
    const base = String(p.baseUrl);
    const old = OLD_RELAY.exec(base); // l'ancienne forme, par le relais : le serveur est derrière
    const upstream = (old ? `${old[1].toLowerCase()}://${old[2]}` : base).replace(/\/$/, "");
    const key = p.apiKey === undefined || p.apiKey === null ? "" : String(p.apiKey);
    const secret = KEY_NAME.exec(key)?.[1];
    out[name] = { upstream, ...(secret ? { secret } : key ? { key } : {}), ...(p.api ? { api: String(p.api) } : {}) };
  }
  return out;
}

// Pour le dot : chaque fournisseur passe par la passerelle, sans clé (pi en veut une : un leurre).
export function dotModels(model, vault = "http://dot-vault:8080") {
  const out = JSON.parse(JSON.stringify(model ?? {}));
  out.providers ??= {};
  for (const [name, p] of Object.entries(out.providers)) {
    if (!p?.baseUrl) continue;
    p.baseUrl = `${vault}/model/${encodeURIComponent(name)}`;
    p.apiKey = "dot-vault";
    delete p.description; // pour le prompt du dot (modelInfo), inconnue de pi
  }
  return out;
}

// Pour la proprioception du dot : où tourne chaque fournisseur, sans lui en donner l'adresse.
//   machine : la machine de la personne ; reseau : un serveur de son réseau local ; internet : un service distant.
// La description d'un fournisseur (model.providers.<nom>.description) est écrite par la personne : ce
// qu'est ce serveur et comment il se comporte. Le dot la lit dans son prompt système.
export const PROVIDER_DESCRIPTION_MAX = 800;
export function modelInfo(model) {
  const places = modelPlaces(model);
  const out = {};
  for (const [name, p] of Object.entries(model?.providers ?? {})) {
    const description = String(p?.description ?? "").replace(/\s+/g, " ").trim().slice(0, PROVIDER_DESCRIPTION_MAX);
    if (places[name] || description) out[name] = { ...(places[name] ? { place: places[name] } : {}), ...(description ? { description } : {}) };
  }
  return out;
}

export function modelPlaces(model) {
  const out = {};
  for (const [name, p] of Object.entries(modelProviders(model))) {
    let host = "";
    try {
      host = new URL(p.upstream).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    } catch {}
    out[name] = !host
      ? "inconnu"
      : /^(localhost|127\.|::1$|0\.0\.0\.0$|host\.(docker|containers)\.internal$)/.test(host)
        ? "machine"
        : /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fd|fe80:)/.test(host) || /\.(local|lan|home|internal|ts\.net)$/.test(host) || !host.includes(".")
          ? "reseau"
          : "internet";
  }
  return out;
}

export function extract(file, dir) {
  const { meta, body } = read(file);
  const data = body.toJS() ?? {};
  const env = data.env ?? {};
  const leaks = Object.keys(env).filter((k) => SECRET_LIKE.test(k) && String(env[k] ?? "") !== "");
  if (leaks.length) throw new Error(`ces réglages ressemblent à des secrets : ${leaks.join(", ")}. Le dot les verrait : mets-les dans vault.`);
  const model = JSON.stringify(data.model ?? {});
  if (/"apiKey"\s*:\s*"(sk-|[A-Za-z0-9_-]{24,})/.test(model)) throw new Error("model contient une clé d'API en clair : mets-la dans vault et écris apiKey: \"{{NOM}}\".");
  mkdirSync(dir, { recursive: true });
  const lines = Object.entries(env).map(([k, v]) => `${k}=${v === null || v === undefined ? "" : String(v).replace(/\n/g, " ")}`);
  const info = modelInfo(data.model);
  if (Object.keys(info).length) lines.push(`DOT_MODEL_INFO=${JSON.stringify(info)}`);
  writeFileSync(join(dir, "env"), lines.join("\n") + "\n");
  writeFileSync(join(dir, "models.json"), JSON.stringify(dotModels(data.model ?? { providers: {} }), null, 2) + "\n");
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ name: meta.name, description: meta.description ?? "", onclic: meta.onclic ?? "chat" }) + "\n");
  // Ce que la personne a écrit pour le dot (son rôle, son ton) : ajouté à son prompt système.
  writeFileSync(join(dir, "prompt.md"), meta.prompt ? `${meta.prompt.trim()}\n` : "");
}

const TEMPLATE = (name, description) => `---
name: ${name}
description: ${description || "Ce que fait ce dot, en une ou deux phrases."}
onclic: chat      # double-clic sur ce fichier : le dot est lancé, puis chat (la conversation) ou none
# prompt: |       # facultatif : qui est le dot, son ton, ses règles (ajouté à son prompt système)
#   Tu es …       # chaque ligne indentée de deux espaces ; tout y passe, même « : » et « --- »
---
# Réglages du dot : il les reçoit comme variables d'environnement. Aucun secret ici (voir vault).
env:
  DOT_PROVIDER: local
  DOT_MODEL: mon-modele
  DOT_THINKING: medium
  DOT_INTERFACE: tui          # tui (terminal, dot attach) ou rpc (socket, dot rpc)
  TELEGRAM_OWNER_ID: ""       # ton identifiant Telegram ; vide : pas de Telegram
  DOT_AUTONOMY: prudent       # aucune : un simple agent, il ne travaille que quand tu lui parles ; prudent : seul, il propose objectifs, tâches et veilles ; libre : il les crée
  DOT_RUN_MINUTES: 30
  DOT_MAX_RUNS: 3
  # DOT_IMAGE_MODEL: mon-modele-images   # générer des images (outil generate_image) ; chargé seulement à la demande
  DOT_MEMORY: 8g
  DOT_CPUS: 4
  DOT_PIDS: 2048
  TZ: Europe/Paris

# Les providers de pi (facultatif). baseUrl : le vrai serveur du modèle ; apiKey : un {{NOM}} du vault.
# Le dot ne voit ni l'un ni l'autre : il passe par le coffre, qui ajoute la clé.
model:
  providers:
    local:
      baseUrl: http://host.docker.internal:8080/v1
      api: openai-completions
      apiKey: "{{MODEL_KEY}}"
      # description: "Ce qu'est ce serveur et comment il se comporte (le dot le lit)"
      models:
        - id: mon-modele
          name: Mon modèle local
          reasoning: true
          input: [text]
          contextWindow: 131072
          maxTokens: 32768

# Les secrets : lus par le coffre seul. Le dot n'en manipule aucun : la clé du modèle sert à sa
# passerelle, les autres aux apps du dot (app: <nom>), qui te les demandent à leur mise en service.
vault:
  secrets:
    MODEL_KEY: { value: "" }
  allow: []
`;

// --- La migration : un .dot d'un ancien format, réécrit au format actuel ----------------------------
//
// Le code accepte les anciennes formes, mais rien ne les mettait à jour, et une copie les propageait.
// La migration ne change que ce qui a une forme actuelle équivalente, garde les commentaires, l'en-tête
// et les secrets, et ne réécrit le fichier que s'il y a quelque chose à changer (sauvegarde à côté,
// une fois : .<nom>.dot.avant-migration).
//   - model.providers.*.baseUrl par le relais (http://dot-vault:8080/http/serveur/…) : le vrai serveur ;
//   - vault.secrets.* : hosts et readOnly ne servent plus (le relais est retiré ; une app sort vers
//     les serveurs de son manifeste) ;
//   - env sans DOT_AUTONOMY : le réglage est ajouté en commentaire, pour qu'il se voie.
const AUTONOMY_HINT = "  # DOT_AUTONOMY: prudent     # aucune : un simple agent, il ne travaille que quand tu lui parles ; prudent : seul, il propose objectifs, tâches et veilles ; libre : il les crée";

export function migrateText(text) {
  const docs = YAML.parseAllDocuments(text);
  if (docs.length !== 2 || docs.some((d) => d.errors.length)) parse(text); // l'erreur, dite par parse
  const body = docs[1];
  const changes = [];
  const providers = body.getIn(["model", "providers"]);
  for (const item of YAML.isMap(providers) ? providers.items : []) {
    const name = String(item.key?.value ?? item.key);
    const base = item.value?.get?.("baseUrl");
    const old = OLD_RELAY.exec(String(base ?? ""));
    if (!old) continue;
    item.value.set("baseUrl", `${old[1].toLowerCase()}://${old[2]}`);
    changes.push(`model.providers.${name}.baseUrl : le serveur directement (${old[1].toLowerCase()}://${old[2]}), sans le relais`);
  }
  const secrets = body.getIn(["vault", "secrets"]);
  for (const item of YAML.isMap(secrets) ? secrets.items : []) {
    const name = String(item.key?.value ?? item.key);
    const gone = ["hosts", "readOnly"].filter((k) => YAML.isMap(item.value) && item.value.has(k));
    for (const k of gone) item.value.delete(k);
    if (gone.length) changes.push(`vault.secrets.${name} : ${gone.join(" et ")} retiré${gone.length > 1 ? "s" : ""} (plus utilisé${gone.length > 1 ? "s" : ""})`);
  }
  const head = /^---\n[\s\S]*?\n---\n/.exec(text)?.[0] ?? "---\n---\n";
  let out = changes.length ? head + body.toString({ lineWidth: 0 }).replace(/^---\n/, "") : text;
  if (YAML.isMap(body.get("env", true)) && !body.hasIn(["env", "DOT_AUTONOMY"]) && !/^\s*#\s*DOT_AUTONOMY:/m.test(out)) {
    out = out.replace(/^env:[^\n]*\n/m, (line) => `${line}${AUTONOMY_HINT}\n`);
    changes.push("env : DOT_AUTONOMY ajouté en commentaire (prudent par défaut)");
  }
  parse(out); // jamais un fichier illisible
  return { text: out, changes };
}

export function migrate(file, { backup: keep = true } = {}) {
  const text = readFileSync(file, "utf8");
  const { text: out, changes } = migrateText(text);
  if (!changes.length) return changes;
  if (keep) saveBackup(file, text);
  writeFileSync(file, out); // en place : le fichier garde son propriétaire et ses droits
  return changes;
}

// Un réglage de env, changé sans toucher au reste (commentaires, secrets). Pas de secret dans env.
export function setEnv(file, key, value) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(key ?? "")) throw new Error(`réglage invalide : « ${key} » (MAJUSCULES_ET_CHIFFRES)`);
  if (SECRET_LIKE.test(key)) throw new Error(`${key} ressemble à un secret : le dot verrait env. Un secret va dans vault.`);
  const text = readFileSync(file, "utf8");
  const { body } = parse(text);
  const node = body.getIn(["env", key], true);
  if (YAML.isScalar(node)) node.value = value; // garde son commentaire en bout de ligne
  else body.setIn(["env", key], value);
  const head = /^---\n[\s\S]*?\n---\n/.exec(text)?.[0] ?? "---\n---\n";
  const out = head + body.toString({ lineWidth: 0 }).replace(/^---\n/, "");
  parse(out);
  writeFileSync(file, out);
}

function saveBackup(file, text) {
  const backup = join(dirname(file), `.${basename(file)}.avant-migration`);
  try {
    writeFileSync(backup, text, { mode: 0o600, flag: "wx" });
  } catch {} // une sauvegarde existe déjà : la première est gardée
}

function blank(src, dst, name) {
  const text = readFileSync(src, "utf8");
  const docs = YAML.parseAllDocuments(text);
  const head = docs[0].toJS() ?? {};
  head.name = name;
  if (docs[1].hasIn(["env", "TELEGRAM_OWNER_ID"])) docs[1].setIn(["env", "TELEGRAM_OWNER_ID"], "");
  writeFileSync(dst, serialize(head, docs[1]), { mode: 0o600 });
}

function convert(envFile, modelsFile, vaultFile, dst, name) {
  const env = {};
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  let model = null;
  try {
    model = JSON.parse(readFileSync(modelsFile, "utf8"));
  } catch {}
  const vault = JSON.parse(readFileSync(vaultFile, "utf8"));
  const body = new YAML.Document({ env, ...(model ? { model } : {}), vault });
  body.commentBefore = null;
  for (const name of Object.keys(vault.secrets ?? {})) {
    const node = body.getIn(["vault", "secrets", name], true);
    if (node) node.flow = true;
  }
  writeFileSync(dst, serialize({ name, description: "Ce que fait ce dot, en une ou deux phrases.", onclic: "chat" }, body), { mode: 0o600 });
}

// --- Ligne de commande ---
if (import.meta.url === `file://${process.argv[1]}`) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "extract") extract(args[0], args[1]);
    else if (command === "secret") process.stdout.write(String(readVault(args[0]).secrets?.[args[1]]?.value ?? ""));
    else if (command === "new") {
      if (!NAME.test(args[1] ?? "")) throw new Error("nom invalide (minuscules, chiffres et tirets)");
      writeFileSync(args[0], TEMPLATE(args[1], args.slice(2).join(" ")), { mode: 0o600, flag: "wx" });
    } else if (command === "blank") {
      blank(args[0], args[1], args[2]);
      migrate(args[1], { backup: false }); // une copie sort au format actuel
    } else if (command === "bots") {
      // L'empreinte du bot Telegram de chaque fichier (jamais le jeton) : deux dots sur un même bot se gênent.
      for (const f of args) {
        let token = "";
        try {
          token = String(readVault(f).secrets?.TELEGRAM_TOKEN?.value ?? "");
        } catch {}
        console.log(`${f}\t${token ? createHash("sha256").update(token).digest("hex").slice(0, 12) : ""}`);
      }
    } else if (command === "set") setEnv(args[0], args[1], args.slice(2).join(" "));
    else if (command === "migrate") {
      const changes = migrate(args[0]);
      for (const c of changes) console.log(`  - ${c}`);
    }
    else if (command === "convert") convert(args[0], args[1], args[2], args[3], args[4]);
    else throw new Error("commandes : extract, secret, new, blank, migrate, set, bots, convert");
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
