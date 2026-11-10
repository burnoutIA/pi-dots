// dot-vault — la seule porte de sortie du dot, et le seul endroit où vivent ses secrets.
//
// Les secrets sont une liste nom → valeur (le nœud vault du fichier .dot), chacun avec les serveurs où il a le
// droit d'aller. Le dot ne connaît que les noms. Il écrit {{NOM}} là où il faut le secret, et
// envoie sa requête par le coffre, qui remplace au passage :
//
//   http://dot-vault:8080/https/api.example.com/…     relais vers https://api.example.com/…
//   Authorization: Basic {{basic:SERVICE_USER:SERVICE_PASSWORD}}
//   Authorization: Bearer {{MODEL_KEY}}
//
// Le remplacement se fait dans l'adresse, les en-têtes et un corps texte, et seulement si le serveur
// visé est dans les `hosts` du secret ; un secret `readOnly` n'accompagne que des lectures. Dans la
// réponse, les valeurs utilisées redeviennent {{NOM}} : un serveur qui renvoie ce qu'il reçoit (une
// erreur qui cite l'adresse, un écho) ne les fait pas sortir.
//
// Quand il manque un secret, le dot le demande (POST /_vault/request). Le coffre prévient la
// personne sur Telegram, mais elle répond toujours depuis sa machine (./dot secret), par une porte
// que le dot ne peut pas joindre : la conversation Telegram reste au dot, et une valeur ne passe
// jamais par elle. Le coffre enregistre, puis prévient le dot par sa boîte de dépôt.
//
// Le reste du trafic (HTTPS_PROXY) passe par le proxy sortant : internet ouvert, adresses privées
// refusées sauf celles de `allow`.

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { modelProviders, patchVault, readModel, readVault } from "../dotfile.mjs";
import { readMail } from "./imap.mjs";
import { createGate } from "./gate.mjs";
import { createQuarantine } from "./quarantine.mjs";
import { createGuard } from "./guard.mjs";
import { BUILD_HOSTS, appsOf, createApps } from "./apps.mjs";
import { dependencies, review, vulnerabilities } from "./review.mjs";

const CONFIG_FILE = process.env.VAULT_CONFIG ?? "/vault/dot.dot";
// Le même fichier, vu de la machine : pour dire à la personne où il est.
const DOT_FILE = process.env.DOT_FILE ?? "";
const LOGS = process.env.VAULT_LOGS ?? "/logs";
const INBOX = process.env.VAULT_INBOX ?? "/inbox";
// La quarantaine des sessions exposées : à la racine du dossier du dot, hors de portée du dot.
const QUARANTINE = process.env.VAULT_QUARANTINE ?? join(dirname(CONFIG_FILE), ".quarantaine");
const PORT = Number(process.env.VAULT_PORT ?? 8080);
const OWNER = Number(process.env.TELEGRAM_OWNER_ID);
const TELEGRAM_SECRET = "TELEGRAM_TOKEN";
// Adresse de l'API Telegram (réglable pour les tests, qui utilisent un faux Telegram).
const TELEGRAM_API = (process.env.VAULT_TELEGRAM_API ?? "https://api.telegram.org").replace(/\/$/, "");
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PROPFIND", "REPORT"]);
const NAME = /^[A-Z][A-Z0-9_]*$/;
// Pour dire à la personne quelle commande lancer (./dot @nom secret).
const DOT_NAME = process.env.DOT_NAME ?? "";
const SECRET_COMMAND = `./dot ${DOT_NAME ? `@${DOT_NAME} ` : ""}secret`;

// --- Journal ----------------------------------------------------------------------------------

function day(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function log(type, data = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), role: "coffre", type, ...data });
  try {
    mkdirSync(LOGS, { recursive: true });
    appendFileSync(join(LOGS, `${day()}.jsonl`), line + "\n");
  } catch {}
  if (type !== "net.out") console.log(line);
}

// --- Les secrets ----------------------------------------------------------------------------------

let vault = { secrets: {}, allow: [] };
const quarantine = createQuarantine(QUARANTINE);
// Le gardien : ce qu'une session exposée change dans le dot sans passer par ses outils (voir guard.mjs).
const GUARD_MS = Number(process.env.VAULT_GUARD_MS ?? 5000);
const guard = createGuard({
  root: dirname(CONFIG_FILE),
  qdir: QUARANTINE,
  runMinutes: () => Number(process.env.VAULT_RUN_MINUTES || 30),
  log: (type, data) => {
    log(type, data);
    if (type === "injection.reverted") heldNotice(data.sessions ?? []);
  },
});
const HELD_DAYS = Number(process.env.VAULT_HELD_DAYS ?? 7);

// Les apps (voir apps.mjs) et dot-outils, qui les fait tourner. Le jeton de dot-outils est donné par
// la machine au démarrage, au coffre et à dot-outils seulement.
// Il est rangé à la racine du dossier du dot (.outils.token), que le dot ne voit pas.
const OUTILS_TOKEN_FILE = process.env.VAULT_OUTILS_TOKEN_FILE ?? join(dirname(CONFIG_FILE), ".outils.token");
const outilsToken = () => {
  try {
    return readFileSync(OUTILS_TOKEN_FILE, "utf8").trim();
  } catch {
    return "";
  }
};
const apps = createApps({
  root: dirname(CONFIG_FILE),
  store: process.env.VAULT_APPS ?? join(dirname(CONFIG_FILE), ".apps"),
  token: outilsToken,
  maxChars: () => Number(process.env.VAULT_APP_MAX_CHARS) || undefined,
  secrets: () => vault.secrets,
});
// L'adresse de dot-outils sur le réseau du dot : ce qui en vient sans identité d'app est refusé.
const OUTILS_HOST = process.env.VAULT_OUTILS_HOST ?? "dot-outils";
let outilsIps = { at: 0, ips: new Set() };
async function fromOutils(req) {
  if (Date.now() - outilsIps.at > 30_000) {
    let ips = new Set();
    try {
      ips = new Set((await lookup(OUTILS_HOST, { all: true })).map((a) => a.address));
    } catch {}
    outilsIps = { at: Date.now(), ips };
  }
  const ip = String(req.socket?.remoteAddress ?? "").replace(/^::ffff:/, "");
  return outilsIps.ips.has(ip);
}
// Au proxy : qui demande ? Une app (ou sa construction) ne joint que ses serveurs ; dot-outils sans
// identité d'app, rien. null : le dot, avec ses règles.
async function proxyCaller(req, host, port) {
  const who = apps.whoIs(req.headers["proxy-authorization"]);
  if (!who) {
    if (await fromOutils(req)) throw Object.assign(new Error("dot-outils : une app sort avec son identité (HTTPS_PROXY donné par dot-outils)"), { status: 403, denied: true });
    return null;
  }
  if (!who.active) throw Object.assign(new Error(`app ${who.name} : pas active (ses secrets ne sont pas tous remplis)`), { status: 403, denied: true });
  const hosts = who.kind === "build" ? BUILD_HOSTS : who.hosts;
  if (!hosts.some((p) => matches(p, host, port))) throw Object.assign(new Error(`app ${who.name}${who.kind === "build" ? " (construction)" : ""} : ${host}:${port} n'est pas dans ses serveurs (${hosts.join(", ") || "aucun"})`), { status: 403, denied: true });
  // Un serveur nommé exactement (pas un joker) peut être sur le réseau local, comme pour un secret.
  return { ...who, named: hosts.some((p) => !p.startsWith("*") && matches(p, host, port)) };
}

// La personne est prévenue une fois par session exposée qu'un changement attend sa décision. Elle
// décide depuis sa machine : la conversation Telegram et le chat local passent par le dot.
const noticed = new Set();
function heldNotice(sessions) {
  const fresh = sessions.filter((s) => !noticed.has(s));
  if (sessions.length && !fresh.length) return;
  for (const s of sessions) noticed.add(s);
  notify(
    `⏸ Le dot a lu un contenu qui ressemble à une injection. Les changements qu'il voulait ensuite faire sur lui-même (mémoire, skills, tâches, objectifs…) sont mis de côté : rien n'est appliqué.\n` +
      `Pour les voir et décider, depuis ta machine : ./dot ${DOT_NAME ? `@${DOT_NAME} ` : ""}quarantaine (sans réponse, ils sont jetés au bout de ${HELD_DAYS} jours).\n` +
      `Si c'est notre conversation qui l'a lu, /new la libère tout de suite ; sinon elle repart d'elle-même après un moment sans échange.`,
  );
}

// Une app demande des secrets : la personne les remplit sur sa machine, et c'est ce qui vaut accord.
async function appNotice(app, verdict) {
  // Un secret qui existe déjà (rempli) : la personne y ajoute l'app, sans retaper sa valeur. Les autres
  // ont été ajoutés au fichier par le coffre, vides, avec un commentaire.
  const existing = app.missing.filter((n) => filled(vault.secrets[n]));
  const fresh = app.missing.filter((n) => !existing.includes(n));
  const usage = (n) => verdict.secrets.find((s) => s.nom === n)?.usage;
  await notify(
    `🧩 Le dot veut mettre en service l'app « ${app.name} » : ${app.description}\n` +
      `Fonctions : ${Object.entries(app.functions).map(([f, d]) => `${f} (${d})`).join(" ; ")}\n` +
      `Serveurs : ${app.hosts.join(", ") || "aucun"}\n` +
      `Avis du relecteur (favorable) : ${verdict.resume}\n` +
      (verdict.secrets.length ? `Ses secrets : ${verdict.secrets.map((s) => `${s.nom} → ${s.usage}`).join(" ; ")}\n` : "") +
      `\nSi tu es d'accord, sur ta machine (jamais ici), dans ${fileLabel()} :\n` +
      [
        ...fresh.map((n) => `- remplis ${n} (ligne ajoutée, vide${usage(n) ? ` ; ${usage(n)}` : ""})`),
        ...existing.map((n) => `- ${n} existe déjà : ajoute app: ${appsOf(vault.secrets[n]).length ? `[${[...appsOf(vault.secrets[n]), app.name].join(", ")}]` : app.name}`),
      ].join("\n") +
      `\nL'app démarre quand tout est rempli. Sans réponse, rien ne se passe.`,
  );
}

// --- La relecture des apps (review.mjs) : une à la fois, avec le modèle du dot ou celui du .dot ---

const REVIEW_PROVIDER = () => process.env.VAULT_REVIEW_PROVIDER || "";
const REVIEW_MODEL = () => process.env.VAULT_REVIEW_MODEL || "";
// Les sources de la relecture (OSV, registres) : réglables pour les tests.
const REVIEW_SOURCES = { osv: process.env.VAULT_OSV_URL, npm: process.env.VAULT_NPM_URL, npmStats: process.env.VAULT_NPM_STATS_URL, pypi: process.env.VAULT_PYPI_URL };
for (const k of Object.keys(REVIEW_SOURCES)) if (!REVIEW_SOURCES[k]) delete REVIEW_SOURCES[k];
let reviewing = Promise.resolve();

function queueReview(name, hash) {
  reviewing = reviewing.then(() => runReview(name, hash)).catch((error) => log("app.review.error", { app: name, error: String(error?.message ?? error).slice(0, 300) }));
  return reviewing;
}

async function runReview(name, hash) {
  const cand = apps.candidate(name);
  if (!cand || cand.hash !== hash) return;
  let verdict;
  try {
    const p = providers[REVIEW_PROVIDER()];
    if (!p || !REVIEW_MODEL()) throw new Error(`pas de modèle pour relire (fournisseur « ${REVIEW_PROVIDER()} », modèle « ${REVIEW_MODEL()} » : DOT_PROVIDER et DOT_MODEL, ou DOT_REVIEW_PROVIDER et DOT_REVIEW_MODEL)`);
    const key = p.secret ? (filled(vault.secrets[p.secret]) ? await valueOf(p.secret) : "") : (p.key ?? "");
    // Le relecteur attend son tour derrière la conversation, comme un run.
    const { promise } = gate.enabled ? gate.acquire("worker") : { promise: Promise.resolve({ release() {} }) };
    const turn = await promise;
    try {
      log("app.review.start", { app: name, hash: hash.slice(0, 12), model: REVIEW_MODEL() });
      verdict = await review({ dir: cand.dir, manifest: cand.manifest, model: { upstream: p.upstream, api: p.api, key, model: REVIEW_MODEL() }, sources: REVIEW_SOURCES });
    } finally {
      turn.release();
    }
  } catch (error) {
    // Sans relecture, pas de mise en service : la candidate est refusée, avec la raison (technique).
    verdict = { verdict: "défavorable", resume: "La relecture n'a pas pu se faire.", secrets: [], raisons: [`relecture impossible : ${String(error?.message ?? error).slice(0, 300)}`], deps: [], vulns: {} };
  }
  const result = apps.decide(name, hash, verdict);
  if (!result) return; // une nouvelle demande l'a remplacée entre-temps
  log("app.review", { app: name, hash: hash.slice(0, 12), verdict: verdict.verdict, raisons: verdict.raisons.slice(0, 5) });
  if (verdict.verdict !== "favorable") {
    tellDot(`app-${name}-${hash.slice(0, 8)}`, `La relecture de ton app « ${name} » est défavorable : elle n'est pas mise en service.${result.status === "active" || result.status === "secrets" ? " Sa version précédente reste en service." : ""}\nRaisons :\n${verdict.raisons.map((r) => `- ${r}`).join("\n") || "- (aucune donnée)"}\nCorrige-la puis redemande sa mise en service.`);
    return;
  }
  // Les secrets qui n'existent pas encore : ajoutés au fichier, vides, avec ce qu'il faut y mettre.
  const absent = result.missing.filter((n) => !vault.secrets[n]);
  if (absent.length) {
    try {
      patchVault(CONFIG_FILE, { secrets: Object.fromEntries(absent.map((n) => [n, { value: "", app: name }])), comments: Object.fromEntries(absent.map((n) => [n, cand.manifest.secrets[n]])) });
    } catch (error) {
      log("vault.config.error", { error: `lignes de l'app ${name} non ajoutées : ${error.message}` });
    }
  }
  if (result.missing.length) {
    await appNotice(result, verdict);
    tellDot(`app-${name}-${hash.slice(0, 8)}`, `La relecture de ton app « ${name} » est favorable. Elle démarrera quand la personne aura rempli ses secrets (${result.missing.join(", ")}) ; elle est prévenue. Mets le travail qui en dépend en attente.`);
  } else {
    if (result.replaced) await notify(`🧩 Le dot a modifié l'app « ${name} ». Avis du relecteur (favorable) : ${verdict.resume}\nLa nouvelle version est en service. Pour couper l'app : ./dot ${DOT_NAME ? `@${DOT_NAME} ` : ""}apps couper ${name}`);
    tellDot(`app-${name}-${hash.slice(0, 8)}`, `La relecture de ton app « ${name} » est favorable, et ses secrets sont remplis : elle démarre, ses fonctions arrivent dans quelques secondes.`);
  }
}

// Chaque jour, sans modèle : les vulnérabilités publiées depuis, dans les dépendances des apps en service.
async function dailyVulnerabilities() {
  for (const app of apps.inService()) {
    try {
      const found = await vulnerabilities(dependencies(app.dir), REVIEW_SOURCES);
      const known = new Set(app.knownVulns ?? Object.values(app.review?.vulns ?? {}).flat().map((v) => v.id));
      const fresh = [...found].flatMap(([dep, list]) => list.filter((v) => !known.has(v.id)).map((v) => ({ dep, ...v })));
      apps.note(app.name, "knownVulns", [...known, ...fresh.map((v) => v.id)]);
      if (!fresh.length) continue;
      log("app.cve", { app: app.name, vulns: fresh.map((v) => `${v.dep} ${v.id} (${v.severity})`) });
      await notify(`⚠️ Une vulnérabilité publiée concerne l'app « ${app.name} » :\n${fresh.map((v) => `- ${v.dep} : ${v.id} (gravité ${v.severity}) ${v.summary}`).join("\n")}\nLe dot peut proposer une mise à jour (relue à son tour). Pour couper l'app : ./dot ${DOT_NAME ? `@${DOT_NAME} ` : ""}apps couper ${app.name}`);
      tellDot(`cve-${app.name}-${fresh[0].id}`, `Une vulnérabilité publiée concerne ton app « ${app.name} » : ${fresh.map((v) => `${v.dep} ${v.id} (${v.severity})`).join(", ")}. Propose une mise à jour de ses dépendances (une nouvelle demande de mise en service, relue à son tour).`);
    } catch (error) {
      log("app.cve.error", { app: app.name, error: String(error?.message ?? error).slice(0, 200) });
    }
  }
}

// Ta décision sur un changement mis de côté.
async function decide(id, accept) {
  const entry = quarantine.get(id);
  if (!entry) throw Object.assign(new Error("Ce changement n'est plus en attente."), { status: 404 });
  if (!accept) {
    quarantine.remove(id);
    log("injection.refused", { id });
    return "Refusé : jeté.";
  }
  if (entry.kind === "fichiers") {
    guard.restore(entry);
    quarantine.remove(id);
    log("injection.accepted", { id, kind: entry.kind });
    return "Accepté : remis en place.";
  }
  // Un appel d'outil du dot : l'extension le fait elle-même, sans le modèle, quand aucune session
  // n'est exposée (sinon le gardien retirerait le changement aussitôt).
  quarantine.accept(id);
  log("injection.accepted", { id, tool: entry.tool });
  return guard.open().length
    ? "Accepté : le dot le fera dès qu'aucune session n'est exposée (pour la conversation : /new)."
    : "Accepté : le dot va le faire.";
}

// Les secrets vivent dans le nœud `vault` du fichier du dot (<nom>.dot) ; le coffre est le seul à le lire.
// Lit et vérifie ce nœud ; une erreur dit ce qui ne va pas.
function parseVault() {
  const raw = readVault(CONFIG_FILE);
  const next = { secrets: raw.secrets ?? {}, allow: raw.allow ?? [] };
  for (const [name, secret] of Object.entries(next.secrets)) {
    if (!NAME.test(name)) throw new Error(`nom de secret invalide : ${name} (MAJUSCULES_ET_CHIFFRES)`);
    if (!secret || typeof secret !== "object") throw new Error(`secret ${name} : { value: "…", hosts: [ … ] } attendu`);
    if (secret.app !== undefined && (!appsOf(secret).length || appsOf(secret).some((a) => !/^[a-z][a-z0-9-]{0,39}$/.test(a)))) throw new Error(`secret ${name} : app « ${secret.app} » (le nom d'une app du dot, ou une liste : [mail, agenda])`);
    if (secret.app === undefined && (!Array.isArray(secret.hosts) || !secret.hosts.length)) throw new Error(`secret ${name} : « hosts » manquant (où il a le droit d'aller)`);
    if (secret.app !== undefined) secret.hosts = []; // une app ne sort que vers les serveurs de son manifeste
    if (secret.oauth && !secret.oauth.tokenUrl) throw new Error(`secret ${name} : oauth.tokenUrl manquant (adresse de renouvellement du jeton)`);
  }
  return { next, pending: raw._pending ?? null };
}
// Les fournisseurs du modèle (nœud model du .dot) : où envoyer les appels, et avec quelle clé.
let providers = {};
const readProviders = () => {
  try {
    return modelProviders(readModel(CONFIG_FILE));
  } catch {
    return providers;
  }
};
// Les secrets qui ne servent qu'aux passerelles et aux apps : le dot ne peut pas les placer lui-même.
const gatewayOnly = () =>
  new Set([TELEGRAM_SECRET, ...Object.values(providers).map((p) => p.secret).filter(Boolean), ...Object.entries(vault.secrets).filter(([, s]) => s?.app).map(([n]) => n)]);
const reservedReason = (name) => {
  const where = name === TELEGRAM_SECRET ? "à la passerelle Telegram (http://dot-vault:8080/telegram/<méthode>)" : vault.secrets[name]?.app ? `${appsOf(vault.secrets[name]).length > 1 ? "aux apps" : "à l'app"} « ${appsOf(vault.secrets[name]).join(" », « ")} » (ses fonctions, chez toi en MCP)` : "à la passerelle du modèle";
  return `le secret ${name} ne sert qu'${where} : il ne se place pas dans une requête`;
};

function load() {
  const read = parseVault();
  vault = read.next;
  providers = readProviders();
  pending = read.pending;
  seenStamp = fileStamp();
}

// Le coffre n'écrit que ce qu'il change (les secrets nommés, sa demande en cours) : ce que la
// personne a écrit à la main est gardé.
function save(names = []) {
  const before = fileStamp();
  patchVault(CONFIG_FILE, { secrets: Object.fromEntries(names.map((n) => [n, vault.secrets[n]])), pending: pending ?? null });
  // Notre propre écriture n'est pas un changement à relire, sauf si la personne a écrit juste avant.
  if (before === seenStamp) seenStamp = fileStamp();
}

// Une ligne pas encore remplie (value: "") n'est pas un secret utilisable.
const filled = (secret) => !!secret && (!!secret.oauth || String(secret.value ?? "") !== "");
const valueKey = (secret) => JSON.stringify(secret?.oauth ?? secret?.value ?? null);

// --- Le fichier, relu quand la personne le modifie ------------------------------------------------

let seenStamp = "";
let lastReadError = "";
function fileStamp() {
  try {
    const s = statSync(CONFIG_FILE);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "";
  }
}

async function reload() {
  const stamp = fileStamp();
  if (!stamp || stamp === seenStamp) return;
  seenStamp = stamp;
  let next;
  try {
    next = parseVault().next;
  } catch (error) {
    // Peut-être en cours d'écriture : on garde la version précédente, et on le dit une fois.
    if (error.message !== lastReadError) {
      lastReadError = error.message;
      log("vault.config.error", { error: error.message });
      await notify(`⚠️ Le coffre ne peut pas relire ${fileLabel()} : ${error.message}\nIl garde la version précédente jusqu'à ce que le fichier soit corrigé.`);
    }
    return;
  }
  lastReadError = "";
  const before = vault.secrets;
  vault = next;
  providers = readProviders();
  // Les secrets remplis ou changés à la main (les noms seulement, jamais les valeurs).
  const changed = Object.keys(next.secrets).filter((n) => filled(next.secrets[n]) && valueKey(before[n]) !== valueKey(next.secrets[n]));
  for (const name of changed) accessTokens.delete(name);
  log("vault.reload", { secrets: Object.keys(next.secrets), changed });
  await byHand(changed);
}

// La demande en cours a peut-être été faite à la main, dans le fichier.
async function byHand(changed) {
  if (!pending) return;
  if (pending.type === "extend") {
    const done = pending.names.every((n) => pending.hosts.every((h) => vault.secrets[n]?.hosts?.map(String).map((x) => x.toLowerCase()).includes(h)));
    if (done) await finish("saved", { byHand: true });
    return;
  }
  const wanted = pending.fields.map((f) => f.name);
  const hand = changed.filter((n) => wanted.includes(n));
  if (!hand.length) return;
  pending.byHand = [...new Set([...(pending.byHand ?? []), ...hand])];
  advance();
  if (pending.index >= pending.fields.length) return finish("saved", { byHand: true });
  save();
}

// Passe les secrets déjà remplis à la main : la machine ne les redemande pas.
function advance() {
  while (pending.index < pending.fields.length && pending.byHand?.includes(pending.fields[pending.index].name)) pending.index += 1;
}

// Motifs de serveur : « api.example.com », « host:8080 », « *.example.com ».
function matches(pattern, host, port) {
  const p = pattern.toLowerCase();
  const [pHost, pPort] = p.split(":");
  if (pPort && Number(pPort) !== port) return false;
  if (pHost.startsWith("*.")) return host.endsWith(pHost.slice(1)) && host.length > pHost.length - 1;
  return host === pHost;
}
const allowedFor = (secret, host, port) => secret.hosts.some((pattern) => matches(pattern, host, port));
const isAllowed = (host, port) => vault.allow.some((pattern) => matches(pattern, host, port));

// --- Jetons OAuth : renouvelés par le coffre, une minute avant leur expiration --------------------

const accessTokens = new Map();

async function oauthToken(name, secret) {
  const cached = accessTokens.get(name);
  if (cached && cached.expires > Date.now() + 60_000) return cached.token;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: secret.oauth.refreshToken,
    client_id: secret.oauth.clientId,
    client_secret: secret.oauth.clientSecret,
  });
  const res = await fetch(secret.oauth.tokenUrl, { method: "POST", body, signal: AbortSignal.timeout(20_000) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    log("oauth.error", { secret: name, status: res.status, error: json.error, detail: json.error_description });
    throw Object.assign(new Error(`renouvellement du jeton ${name} refusé (${json.error ?? res.status})`), { status: 502 });
  }
  accessTokens.set(name, { token: json.access_token, expires: Date.now() + Number(json.expires_in ?? 3600) * 1000 });
  log("oauth.refresh", { secret: name, expiresInS: json.expires_in });
  return json.access_token;
}

async function valueOf(name) {
  const secret = vault.secrets[name];
  if (!secret) throw Object.assign(new Error(`secret inconnu : ${name}. Demande-le avec POST /_vault/request.`), { status: 400 });
  if (!filled(secret)) throw Object.assign(new Error(`secret ${name} pas encore rempli par la personne`), { status: 400 });
  return secret.oauth ? oauthToken(name, secret) : String(secret.value ?? "");
}

// {{NOM}} et {{basic:USER:PASS}}, écrits tels quels ou encodés dans une adresse (%7B%7B…%7D%7D).
const PLACEHOLDER = /(?:\{\{|%7B%7B)\s*([A-Za-z0-9_:]+?)\s*(?:\}\}|%7D%7D)/gi;

// encode : pour un corps de requête, la valeur est échappée selon son format (JSON, formulaire).
async function substitute(text, used, encode = (v) => v) {
  const found = [...text.matchAll(PLACEHOLDER)];
  if (!found.length) return text;
  const values = [];
  for (const match of found) {
    const parts = match[1].split(":");
    if (parts[0].toLowerCase() === "basic" && parts.length === 3) {
      used.add(parts[1]).add(parts[2]);
      const basic = Buffer.from(`${await valueOf(parts[1])}:${await valueOf(parts[2])}`).toString("base64");
      (used.derived ??= new Map()).set(basic, `{{basic:${parts[1]}:${parts[2]}}}`);
      values.push(encode(basic));
    } else {
      used.add(parts[0]);
      values.push(encode(await valueOf(parts[0])));
    }
  }
  let i = 0;
  return text.replace(PLACEHOLDER, () => values[i++]);
}

// Corps texte où les marqueurs sont remplacés (un login en JSON, un formulaire). Les autres
// (fichiers, binaire) passent tels quels, sans être lus en mémoire.
const BODY_MAX = 1024 * 1024;
function bodyEncoder(contentType = "") {
  const type = contentType.split(";")[0].trim().toLowerCase();
  if (type === "application/json" || type.endsWith("+json")) return (v) => JSON.stringify(v).slice(1, -1);
  if (type === "application/x-www-form-urlencoded") return encodeURIComponent;
  if (type.startsWith("text/")) return (v) => v;
  return null;
}

async function readText(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_MAX) throw Object.assign(new Error(`corps trop gros pour y remplacer des secrets (plus de ${BODY_MAX} octets)`), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// --- Adresses privées -------------------------------------------------------------------------------

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return isPrivate(v6.slice(7));
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || /^fe[89ab]/.test(v6);
}

// Résout puis vérifie ; la connexion se fait à l'adresse vérifiée (pas de changement entre-temps).
async function resolveAllowed(host, port, explicitlyAllowed = false) {
  const { address } = await lookup(host);
  if (isPrivate(address) && !explicitlyAllowed && !isAllowed(host, port)) {
    throw Object.assign(new Error(`adresse privée refusée : ${host} (${address})`), { status: 403, denied: true });
  }
  return address;
}

// --- Proxy sortant : CONNECT (HTTPS) --------------------------------------------------------------

function onConnect(req, client, head) {
  const [host, portText] = String(req.url).split(":");
  const port = Number(portText || 443);
  // Écouté dès le début : le client peut couper pendant la résolution ou après un refus, et une
  // erreur sans écouteur ferait tomber le coffre, donc tout le réseau du dot.
  let upstream;
  client.on("error", () => upstream?.destroy());
  proxyCaller(req, host.toLowerCase(), port)
    .then((app) => resolveAllowed(host, port, !!app?.named).then((address) => ({ app, address })))
    .then(({ app, address }) => {
      upstream = net.connect(port, address, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      log("net.out", { method: "CONNECT", host, port, ...(app ? { app: app.name, build: app.kind === "build" || undefined } : {}) });
    })
    .catch((error) => {
      log(error.denied ? "net.denied" : "net.error", { method: "CONNECT", host, port, error: error.message });
      client.end(`HTTP/1.1 ${error.denied ? "403 Forbidden" : "502 Bad Gateway"}\r\ncontent-type: text/plain\r\n\r\n${error.message}\n`);
    });
}

// --- Transmission ---------------------------------------------------------------------------------

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"]);

// --- Masquage des réponses ------------------------------------------------------------------------

// Les valeurs utilisées par la requête, sous leurs formes courantes (brute, dans une adresse, dans du
// JSON), à remplacer par leur nom dans la réponse. Trop courte, une valeur ne se masque pas : elle
// abîmerait tout le texte.
async function redactions(used) {
  const pairs = new Map();
  const add = (value, label) => {
    for (const form of new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])) {
      if (form.length >= 4) pairs.set(form, label);
    }
  };
  for (const name of used) add(await valueOf(name), `{{${name}}}`);
  for (const [value, label] of used.derived ?? []) add(value, label);
  return [...pairs].map(([value, label]) => [Buffer.from(value), Buffer.from(label)]);
}

function scrub(buf, pairs) {
  for (const [needle, label] of pairs) {
    let start = 0;
    let i;
    const parts = [];
    while ((i = buf.indexOf(needle, start)) !== -1) {
      parts.push(buf.subarray(start, i), label);
      start = i + needle.length;
    }
    if (parts.length) buf = Buffer.concat([...parts, buf.subarray(start)]);
  }
  return buf;
}

// En flux : on garde la fin de chaque morceau, au cas où une valeur serait coupée entre deux.
function redactor(pairs) {
  const keep = Math.max(...pairs.map(([needle]) => needle.length)) - 1;
  let tail = Buffer.alloc(0);
  return new Transform({
    transform(chunk, _encoding, done) {
      const buf = scrub(Buffer.concat([tail, chunk]), pairs);
      const cut = Math.max(0, buf.length - keep);
      tail = buf.subarray(cut);
      done(null, buf.subarray(0, cut));
    },
    flush(done) {
      done(null, scrub(tail, pairs));
    },
  });
}

function forward(req, res, target, headers, address, { onStatus, body, redact = [] } = {}) {
  const out = { ...headers, host: target.host };
  const lib = target.protocol === "https:" ? https : http;
  const upstream = lib.request(
    {
      protocol: target.protocol,
      hostname: address ?? target.hostname,
      servername: net.isIP(target.hostname) ? undefined : target.hostname, // TLS : certificat vérifié pour le vrai nom
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: target.pathname + target.search,
      headers: out,
    },
    (answer) => {
      onStatus?.(answer.statusCode ?? 502);
      if (!redact.length) {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        return answer.pipe(res);
      }
      const answerHeaders = {};
      for (const [name, value] of Object.entries(answer.headers)) {
        if (name === "content-length" || name === "transfer-encoding") continue; // la taille change
        answerHeaders[name] = Array.isArray(value) ? value.map((v) => scrub(Buffer.from(v), redact).toString()) : scrub(Buffer.from(String(value)), redact).toString();
      }
      res.writeHead(answer.statusCode ?? 502, answerHeaders);
      answer.pipe(redactor(redact)).pipe(res);
    },
  );
  upstream.on("error", (error) => {
    log("net.error", { host: target.hostname, error: error.message });
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end(`${error.message}\n`);
  });
  req.on("aborted", () => upstream.destroy());
  if (body) upstream.end(body);
  else req.pipe(upstream);
}

function reply(res, status, body) {
  res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json" });
  res.end(typeof body === "string" ? `${body}\n` : JSON.stringify(body, null, 2));
}

const gate = createGate({
  slots: Number(process.env.VAULT_MODEL_SLOTS || 1), // 0 : pas de file
  graceMs: Number(process.env.VAULT_MODEL_GRACE_MS || 4000),
  holdMs: Number(process.env.VAULT_MODEL_HOLD_MS || 15 * 60_000),
  onHoldExpired: (role) => log("model.hold", { caller: role === "worker" ? "run" : "conversation", note: "appel trop long : sa place est rendue" }),
});

// Relais : /https/<serveur[:port]>/<chemin> — c'est là que les secrets sont remplacés.
async function relay(req, res, scheme, rest, search) {
  const [hostPort, ...path] = rest;
  const target = new URL(`${scheme}://${hostPort}/${path.join("/")}${search}`);
  const host = target.hostname.toLowerCase();
  const port = Number(target.port || (scheme === "https" ? 443 : 80));
  const used = new Set();

  target.pathname = await substitute(target.pathname, used);
  target.search = await substitute(target.search, used);
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (HOP.has(name)) continue;
    headers[name] = Array.isArray(value) ? value : await substitute(String(value), used);
  }
  // Le corps n'est rempli que sur demande (en-tête x-vault-body: fill) : un appel au modèle transporte
  // la conversation, où {{NOM}} apparaît comme du texte, et ne doit jamais recevoir de valeur.
  delete headers["x-vault-body"];
  delete headers["x-dot-role"];
  let body;
  const encode = req.headers["x-vault-body"] === "fill" ? bodyEncoder(req.headers["content-type"]) : null;
  if (encode && !READ_METHODS.has(String(req.method).toUpperCase())) {
    body = Buffer.from(await substitute(await readText(req), used, encode), "utf8");
    headers["content-length"] = String(body.length);
  }

  const reserved = gatewayOnly();
  for (const name of used) {
    if (reserved.has(name)) {
      throw Object.assign(new Error(reservedReason(name)), { status: 403, denied: true, secret: name });
    }
    const secret = vault.secrets[name];
    if (!allowedFor(secret, host, port)) {
      throw Object.assign(new Error(`le secret ${name} n'a pas le droit d'aller vers ${host}:${port} (autorisé : ${secret.hosts.join(", ")})`), { status: 403, denied: true, secret: name });
    }
    if (secret.readOnly && !READ_METHODS.has(String(req.method).toUpperCase())) {
      throw Object.assign(new Error(`le secret ${name} est en lecture seule : ${req.method} refusé`), { status: 403, denied: true, secret: name });
    }
  }
  // Un serveur privé (la machine hôte, le réseau local) est permis s'il est nommé par un secret utilisé.
  const named = [...used].some((name) => vault.secrets[name].hosts.some((p) => !p.startsWith("*") && matches(p, host, port)));
  const address = await resolveAllowed(host, port, named);
  if (!used.size) log("net.out", { method: req.method, host, port, relay: true });
  // Une réponse compressée ne se relit pas : on la demande en clair dès qu'un secret est parti.
  if (used.size) headers["accept-encoding"] = "identity";

  if (!(await waitTurn(req, res))) return;

  forward(req, res, target, headers, address, {
    body,
    redact: used.size ? await redactions(used) : [],
    onStatus: (status) => {
      if (status === 401) for (const name of used) accessTokens.delete(name);
      if (status >= 500) log("net.error", { host, status, secrets: [...used] });
    },
  });
}

// Un appel au modèle (pi l'étiquette x-dot-role) attend son tour : un seul à la fois. Faux si
// l'appelant est parti entre-temps.
async function waitTurn(req, res) {
  const role = req.headers["x-dot-role"];
  if (role === undefined || !gate.enabled || READ_METHODS.has(String(req.method).toUpperCase())) return true;
  const caller = role === "worker" ? "run" : "conversation";
  const { promise, cancel } = gate.acquire(role);
  let turn = null;
  res.on("close", () => (turn ? turn.release() : cancel()));
  turn = await promise;
  if (res.destroyed) {
    turn.release();
    return false;
  }
  if (turn.waitedMs >= 1000) log("model.wait", { caller, waitedMs: turn.waitedMs, ahead: turn.ahead });
  return true;
}

// --- Passerelles : le coffre appelle pour le dot, avec un secret que le dot ne place jamais --------

// Les en-têtes où pi met la clé du modèle, selon l'API (OpenAI, Anthropic, Google, Azure).
const AUTH_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "api-key"];

// Le modèle : http://dot-vault:8080/model/<fournisseur>/<chemin> → le serveur du .dot, avec sa clé.
async function modelGateway(req, res, name, rest, search) {
  const p = providers[decodeURIComponent(name ?? "")];
  if (!p) throw Object.assign(new Error(`fournisseur inconnu : ${name} (nœud model du fichier du dot)`), { status: 404 });
  const target = new URL(`${p.upstream}/${rest.join("/")}${search}`);
  const host = target.hostname.toLowerCase();
  const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
  let key = p.key ?? "";
  if (p.secret) {
    if (!filled(vault.secrets[p.secret])) throw Object.assign(new Error(`la clé du modèle (${p.secret}) n'est pas remplie dans le fichier du dot`), { status: 503, secret: p.secret });
    key = await valueOf(p.secret);
  }
  const headers = {};
  for (const [h, value] of Object.entries(req.headers)) if (!HOP.has(h) && h !== "x-dot-role" && !h.startsWith("x-vault")) headers[h] = value;
  // La clé ne va que là où pi l'attend, à la place du leurre ; sans clé, le leurre est retiré.
  for (const h of AUTH_HEADERS) {
    if (headers[h] === undefined) continue;
    if (!key) delete headers[h];
    else headers[h] = h === "authorization" ? `${/^\s*(\w+)\s/.exec(String(headers[h]))?.[1] ?? "Bearer"} ${key}` : key;
  }
  // Le serveur du modèle est celui que la personne a écrit : permis même sur la machine ou le réseau local.
  const address = await resolveAllowed(host, port, true);
  if (key) headers["accept-encoding"] = "identity";
  if (!(await waitTurn(req, res))) return;
  forward(req, res, target, headers, address, {
    redact: p.secret ? await redactions(new Set([p.secret])) : key ? [[Buffer.from(key), Buffer.from("{{clé}}")]] : [],
    onStatus: (status) => {
      if (status === 401 && p.secret) accessTokens.delete(p.secret);
      if (status >= 500) log("net.error", { host, status, gateway: "model" });
    },
  });
}

// Telegram : http://dot-vault:8080/telegram/<méthode> et /telegram/file/<chemin> → l'API du bot.
async function telegramGateway(req, res, rest, search) {
  const token = vault.secrets[TELEGRAM_SECRET]?.value;
  if (!token) throw Object.assign(new Error(`${TELEGRAM_SECRET} n'est pas rempli dans le fichier du dot`), { status: 503 });
  const file = rest[0] === "file";
  const target = new URL(`${TELEGRAM_API}/${file ? "file/" : ""}bot${token}/${(file ? rest.slice(1) : rest).join("/")}${search}`);
  const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
  const address = await resolveAllowed(target.hostname, port, true);
  const headers = {};
  for (const [h, value] of Object.entries(req.headers)) if (!HOP.has(h) && !AUTH_HEADERS.includes(h)) headers[h] = value;
  headers["accept-encoding"] = "identity";
  forward(req, res, target, headers, address, { redact: await redactions(new Set([TELEGRAM_SECRET])) });
}

// --- Demandes de secrets ------------------------------------------------------------------------

// La demande en cours (une à la fois). Elle est gardée dans le fichier du dot : un redémarrage du
// coffre ne la perd pas. Deux sortes :
//   - values : la personne envoie une valeur par secret ;
//   - extend : la personne répond oui ou non pour élargir les serveurs d'un secret existant.
let pending = null; // { id, type, fields, index, values, hosts, readOnly, purpose, names, created }
const PENDING_MINUTES = Number(process.env.VAULT_PENDING_MINUTES ?? 30);

async function telegram(method, params) {
  const token = vault.secrets[TELEGRAM_SECRET]?.value;
  if (!token || !Number.isInteger(OWNER)) throw new Error("Telegram n'est pas configuré dans le coffre");
  const res = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`Telegram ${method} : ${json.description}`);
  return json.result;
}

const telegramReady = () => !!vault.secrets[TELEGRAM_SECRET] && Number.isInteger(OWNER);
const notify = (text) => (telegramReady() ? telegram("sendMessage", { chat_id: OWNER, text }).catch(() => {}) : Promise.resolve());
const fileLabel = () => (DOT_FILE ? DOT_FILE : "le fichier .dot du dot");
const html = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Les lignes à coller dans le fichier, prêtes à remplir.
const yamlHost = (h) => (/^[a-z0-9.-]+(:\d+)?$/.test(h) ? h : `"${h}"`);
const yamlHosts = (hosts) => `[ ${hosts.map(yamlHost).join(", ")} ]`;
function yamlLines(request) {
  if (request.type === "extend") {
    return request.names.map((n) => `    ${n}: { …, hosts: ${yamlHosts([...new Set([...(vault.secrets[n]?.hosts ?? []), ...request.hosts])])} }`);
  }
  const width = Math.max(...request.fields.map((f) => f.name.length));
  return request.fields.map((f) => `    ${`${f.name}:`.padEnd(width + 1)} { value: "", hosts: ${yamlHosts(request.hosts)}${request.readOnly ? ", readOnly: true" : ""} }  # ${f.label}`);
}

// Prévient la personne sur Telegram (s'il est configuré). Ce n'est qu'une notification : elle
// répond depuis sa machine, avec ./dot secret ou en écrivant dans le fichier du dot.
function ask(resumed = false) {
  if (!telegramReady()) return Promise.resolve();
  const intro = resumed ? ["<i>(Le coffre a redémarré : la demande est toujours en cours.)</i>"] : [];
  const extend = pending.type === "extend";
  const lines = extend
    ? [
        "🔐 <b>Le dot demande d'élargir un accès.</b>",
        `Pour : ${html(pending.purpose)}`,
        `Secrets : ${html(pending.names.join(", "))}`,
        `Aujourd'hui autorisés vers : ${html([...new Set(pending.names.flatMap((n) => vault.secrets[n]?.hosts ?? []))].join(", "))}`,
        `Demandé en plus : ${html(pending.hosts.join(", "))}`,
      ]
    : [
        "🔐 <b>Le dot demande un accès.</b>",
        `Pour : ${html(pending.purpose)}`,
        `Secrets : ${html(pending.fields.map((f) => `${f.label} (${f.name})${vault.secrets[f.name] ? ", remplace la valeur enregistrée" : ""}`).join(" ; "))}`,
        `Envoyés uniquement à : ${html(pending.hosts.join(", "))}`,
        pending.readOnly ? "Lecture seule : oui" : "Lecture seule : non (lecture et écriture)",
      ];
  const how = [
    "",
    "<b>N'envoie aucune valeur ici</b> : cette conversation est lue par le dot. Pour répondre, au choix :",
    `1. sur ta machine : <code>${html(SECRET_COMMAND)}</code>${extend ? " (oui ou non)" : ""}`,
    extend
      ? `2. ou dans <code>${html(fileLabel())}</code>, sous <code>vault</code> → <code>secrets</code>, mets ces serveurs dans <code>hosts</code> :`
      : `2. ou dans <code>${html(fileLabel())}</code>, sous <code>vault</code> → <code>secrets</code>, colle ${pending.fields.length > 1 ? "ces lignes" : "cette ligne"} et remplis <code>value</code> :`,
    `<pre>${html(yamlLines(pending).join("\n"))}</pre>`,
    "Le coffre voit la modification tout seul, sans redémarrage.",
  ];
  return telegram("sendMessage", { chat_id: OWNER, text: [...intro, ...lines, ...how].join("\n"), parse_mode: "HTML" });
}

function tellDot(id, text) {
  const body = `[message du coffre, pas de la personne]\n${text}\n`;
  guard.trust(`inbox:coffre-${id}.txt`, body); // un message du coffre n'est jamais pris pour celui d'une session exposée
  try {
    mkdirSync(INBOX, { recursive: true });
    writeFileSync(join(INBOX, `coffre-${id}.txt`), body);
  } catch {}
}

// outcome : saved | cancelled | expired. byHand : la personne l'a fait elle-même dans le fichier.
async function finish(outcome, { byHand = false } = {}) {
  const request = pending;
  pending = null;
  const names = request.type === "extend" ? request.names : request.fields.map((f) => f.name);
  const how = byHand ? " (dans le fichier)" : "";
  if (outcome !== "saved") {
    save();
    const why = outcome === "expired" ? `sans réponse depuis ${PENDING_MINUTES} min` : "refusée par la personne";
    log(outcome === "expired" ? "secret.expired" : "secret.cancelled", { request: request.id, type: request.type, names });
    tellDot(request.id, `La demande (${request.type === "extend" ? "élargir" : "secrets"} ${names.join(", ")} — ${request.purpose}) est ${why}. Ne la répète pas sans que la personne te le demande.`);
    await telegram("sendMessage", { chat_id: OWNER, text: outcome === "expired" ? "Demande expirée : rien n'a été enregistré." : "Demande annulée : rien n'a été enregistré." }).catch(() => {});
    return;
  }
  if (request.type === "extend") {
    for (const name of names) {
      const secret = vault.secrets[name];
      if (secret) secret.hosts = [...new Set([...secret.hosts, ...request.hosts])];
    }
    save(byHand ? [] : names);
    log("secret.extended", { request: request.id, names, hosts: request.hosts, byHand: byHand || undefined });
    tellDot(request.id, `La personne a accepté : ${names.join(", ")} peuvent maintenant aussi aller vers ${request.hosts.join(", ")}.`);
    await telegram("sendMessage", { chat_id: OWNER, text: `✅ Accès élargi${how} : ${names.join(", ")} → ${request.hosts.join(", ")}.` }).catch(() => {});
    return;
  }
  // Les valeurs données par la machine ; celles écrites à la main sont déjà dans le fichier.
  const given = request.fields.filter((f) => f.name in request.values).map((f) => f.name);
  for (const name of given) {
    vault.secrets[name] = { value: request.values[name], hosts: request.hosts, ...(request.readOnly ? { readOnly: true } : {}) };
  }
  save(given);
  log("secret.saved", { request: request.id, names, hosts: request.hosts, readOnly: request.readOnly, byHand: request.byHand });
  tellDot(
    request.id,
    `Les secrets ${names.join(", ")} sont disponibles dans le coffre (pour ${request.hosts.join(", ")}${request.readOnly ? ", lecture seule" : ""}). Demande d'origine : ${request.purpose}. Utilise-les avec {{NOM}} dans tes requêtes par le coffre.`,
  );
  await telegram("sendMessage", { chat_id: OWNER, text: `✅ Enregistré dans le coffre${how} : ${names.join(", ")}.` }).catch(() => {});
}

const expired = () => pending && Date.now() - new Date(pending.created).getTime() > PENDING_MINUTES * 60_000;

// Une réponse de la personne à la demande en cours (depuis sa machine, par la porte d'administration).
// Renvoie ce qu'il faut lui dire ensuite.
async function answer(text) {
  if (!pending) return "Aucune demande en cours.";
  if (/^\/annuler\b/i.test(text)) {
    await finish("cancelled");
    return "Demande annulée : rien n'a été enregistré.";
  }
  if (pending.type === "extend") {
    if (/^(oui|o|yes|y|ok)\b/i.test(text)) {
      await finish("saved");
      return "Accès élargi.";
    }
    if (/^(non|n|no)\b/i.test(text)) {
      await finish("cancelled");
      return "Refusé : rien n'a changé.";
    }
    return "Réponds oui ou non (ou /annuler).";
  }
  pending.values[pending.fields[pending.index].name] = text;
  pending.index += 1;
  advance();
  if (pending.index < pending.fields.length) {
    save();
    return "Valeur reçue.";
  }
  const names = pending.fields.map((f) => f.name);
  await finish("saved");
  return `Enregistré dans le coffre : ${names.join(", ")}.`;
}

// La demande en cours, telle que la personne la voit (sans aucune valeur).
function question() {
  if (!pending) return null;
  if (pending.type === "extend") {
    return { id: pending.id, type: "extend", purpose: pending.purpose, names: pending.names, hosts: pending.hosts };
  }
  const field = pending.fields[pending.index];
  return { id: pending.id, type: "values", purpose: pending.purpose, hosts: pending.hosts, readOnly: pending.readOnly, step: `${pending.index + 1}/${pending.fields.length}`, name: field.name, label: field.label, replaces: !!vault.secrets[field.name] };
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Pas de joker trop large : « *.example.com » oui, « * » ou « *.com » non.
const HOST = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$|^[a-z0-9-]+(\.[a-z0-9-]+)*:\d+$/;
const HOSTS_HELP = "hosts : les serveurs où ces secrets auront le droit d'aller (ex. *.example.com, api.example.com, host.docker.internal:8080)";

async function startRequest(res, request) {
  if (pending) {
    const what = pending.type === "extend" ? pending.names : pending.fields.map((f) => f.name);
    return reply(res, 409, `une demande est déjà en cours (${what.join(", ")}) : attends sa réponse`);
  }
  pending = { id: randomBytes(3).toString("hex"), created: new Date().toISOString(), ...request };
  try {
    await ask();
  } catch (error) {
    pending = null;
    return reply(res, 502, `message à la personne impossible : ${error.message}`);
  }
  save();
  log("secret.requested", { request: pending.id, type: pending.type, names: pending.names ?? pending.fields.map((f) => f.name), hosts: pending.hosts, readOnly: pending.readOnly, purpose: pending.purpose });
  const how = telegramReady()
    ? "prévenue sur Telegram, elle répond depuis sa machine"
    : "pas de Telegram : dis-lui dans la conversation qu'une demande l'attend et qu'elle y répond depuis sa machine (./dot secret), sans jamais te donner la valeur";
  return reply(res, 202, { id: pending.id, status: `demandé à la personne (${how}) ; tu seras prévenu par ta boîte de dépôt` });
}

// Ce que le dot peut demander et consulter (jamais les valeurs).
async function control(req, res, path) {
  // dot-outils : les apps actives, et la porte de leurs secrets (avec son jeton).
  if (path.startsWith("outils/")) {
    if (!apps.isOutils(req.headers["x-outils-token"])) return reply(res, 403, "jeton de dot-outils attendu");
    if (req.method === "GET" && path === "outils/apps") return reply(res, 200, { apps: apps.active() });
    if (req.method === "GET" && path === "outils/secret") {
      const q = new URL(req.url, "http://vault").searchParams;
      const app = String(q.get("app") ?? "");
      const name = String(q.get("name") ?? "");
      if (!apps.secretFor(app, name)) {
        log("app.secret.denied", { app, secret: name });
        return reply(res, 403, `${name} : pas un secret rempli et rattaché à l'app ${app}`);
      }
      log("app.secret", { app, secret: name });
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      return res.end(await valueOf(name));
    }
    return reply(res, 404, "GET /_vault/outils/apps, GET /_vault/outils/secret?app=…&name=…");
  }
  // Le dot : ses apps, et la mise en service d'une app qu'il a écrite.
  if (req.method === "GET" && path === "apps") return reply(res, 200, { apps: apps.list() });
  if (req.method === "POST" && path === "app") {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return reply(res, 400, 'corps JSON attendu : {"name": "<nom du dossier dans /dot/apps>"}');
    }
    // Une session exposée ne met pas d'app en service (même par une commande) : le coffre ne sait pas
    // laquelle demande, il attend que plus aucune ne le soit.
    if (guard.open().length) return reply(res, 409, { ok: false, reason: "une session qui a lu un contenu suspect est en cours : la mise en service attend qu'elle soit finie. Redemande plus tard." });
    const result = apps.request(String(body.name ?? ""));
    if (!result.ok) {
      log("app.refused", { app: body.name, reason: result.reason });
      return reply(res, 422, { ok: false, reason: result.reason });
    }
    if (result.unchanged) return reply(res, 200, { ...result, message: "Rien n'a changé depuis la version en service." });
    log("app.requested", { app: result.name, hash: result.candidateHash.slice(0, 12) });
    void queueReview(result.name, result.candidateHash);
    return reply(res, 202, {
      ok: true,
      name: result.name,
      status: "relecture",
      message: "Cadre respecté. L'app est en relecture (sécurité, dépendances) : la réponse arrivera dans ta boîte. Continue ton travail sans elle.",
    });
  }
  if (req.method === "GET" && path === "secrets") {
    const list = Object.entries(vault.secrets).filter(([, s]) => filled(s)).map(([name, s]) => ({ name, hosts: s.hosts, readOnly: !!s.readOnly, kind: s.oauth ? "oauth" : "valeur" }));
    const waiting = pending ? { id: pending.id, type: pending.type, names: pending.names ?? pending.fields.map((f) => f.name) } : null;
    return reply(res, 200, { secrets: list, pending: waiting });
  }
  if (req.method === "POST" && (path === "request" || path === "extend")) {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return reply(res, 400, "corps JSON attendu");
    }
    const hosts = (body.hosts ?? []).map((h) => String(h).toLowerCase().trim()).filter(Boolean);
    if (!hosts.length || hosts.some((h) => !HOST.test(h))) return reply(res, 400, HOSTS_HELP);
    if (!body.purpose) return reply(res, 400, "purpose : à quoi serviront ces secrets, en une phrase pour la personne");
    const purpose = String(body.purpose).slice(0, 300);

    if (path === "extend") {
      const names = (body.secrets ?? []).map((f) => (typeof f === "string" ? f : f?.name));
      const missing = names.filter((n) => !vault.secrets[n]);
      if (!names.length || missing.length) return reply(res, 400, `secrets : des noms de secrets existants${missing.length ? ` (inconnus : ${missing.join(", ")})` : ""}`);
      if (names.includes(TELEGRAM_SECRET)) return reply(res, 400, `${TELEGRAM_SECRET} ne s'élargit pas`);
      return startRequest(res, { type: "extend", names, hosts, purpose });
    }

    const fields = (body.secrets ?? []).map((f) => (typeof f === "string" ? { name: f, label: f } : { name: f?.name, label: f?.label || f?.name }));
    if (!fields.length || fields.some((f) => !NAME.test(String(f.name)))) return reply(res, 400, "secrets : une liste de noms en MAJUSCULES (ex. SERVICE_USER), chacun avec un label lisible");
    if (fields.some((f) => f.name === TELEGRAM_SECRET)) return reply(res, 400, `${TELEGRAM_SECRET} ne se demande pas par Telegram`);
    return startRequest(res, { type: "values", fields, index: 0, values: {}, hosts, readOnly: body.readOnly !== false, purpose });
  }
  if (req.method === "POST" && path === "mail") return mail(req, res);
  // Injections (extension dot) : une session exposée, et ce qu'elle voulait changer dans le dot.
  if (req.method === "POST" && (path === "exposed" || path === "held")) {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return reply(res, 400, "corps JSON attendu");
    }
    try {
      if (path === "exposed") {
        const e = quarantine.expose(body);
        guard.expose(e.session, e.role);
        if (body.piSession) guard.poison(String(body.piSession).slice(0, 200));
        log("injection.exposed", { session: e.session, by: e.role, tool: e.tool, level: e.level, excerpt: e.excerpt });
        return reply(res, 200, { ok: true });
      }
      const e = quarantine.hold(body);
      log("injection.held", { id: e.id, session: e.session, by: e.role, tool: e.tool, input: JSON.stringify(e.input).slice(0, 200) });
      heldNotice([e.session]);
      return reply(res, 200, { id: e.id });
    } catch (error) {
      return reply(res, error.status ?? 500, error.message);
    }
  }
  if (req.method === "GET" && path === "held") return reply(res, 200, { held: quarantine.list() });
  // Ce que la personne a accepté, à faire par l'extension : rien tant qu'une session est exposée.
  if (req.method === "GET" && path === "accepted") return reply(res, 200, { accepted: guard.open().length ? [] : quarantine.accepted() });
  if (req.method === "POST" && path === "accepted/done") {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return reply(res, 400, "corps JSON attendu");
    }
    const entry = quarantine.done(String(body.id ?? ""));
    if (!entry) return reply(res, 404, "pas d'accord en attente avec cet id");
    const result = String(body.result ?? "").slice(0, 300);
    log(body.ok ? "injection.applied" : "injection.apply.failed", { id: entry.id, tool: entry.tool, result });
    notify(body.ok ? `✔ Changement accepté, fait : ${entry.tool} ${JSON.stringify(entry.input).slice(0, 200)}` : `⚠ Changement accepté, mais il a échoué : ${entry.tool} — ${result}`);
    return reply(res, 200, { ok: true });
  }
  // La fin d'une session (un run qui s'arrête, la conversation à /new) ; et les sessions exposées en cours.
  if (req.method === "POST" && path === "ended") {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return reply(res, 400, "corps JSON attendu");
    }
    guard.check(); // ce que la session a laissé est jugé tant qu'elle compte encore comme exposée
    guard.end(String(body.session ?? ""));
    return reply(res, 200, { ok: true });
  }
  if (req.method === "GET" && path === "exposure") return reply(res, 200, { open: guard.open(), poisoned: guard.poisoned() });
  // Ce qui oriente un run (fichier déposé, événement, todo, objectif) : venu d'une session exposée ?
  if (req.method === "POST" && (path === "taint" || path === "taint/mark")) {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return reply(res, 400, "corps JSON attendu");
    }
    const key = String(body.key ?? "");
    if (!/^(inbox|event|todo|objective):[^/]{1,200}$/.test(key)) return reply(res, 400, "key : inbox:<fichier>, event:<id>, todo:<id> ou objective:<id>");
    if (path === "taint/mark") {
      guard.taint(key);
      log("injection.tainted", { key });
      return reply(res, 200, { tainted: true });
    }
    return reply(res, 200, { tainted: guard.tainted(key) });
  }
  return reply(res, 404, "GET /_vault/secrets, POST /_vault/request, POST /_vault/extend, POST /_vault/mail");
}

// Lecture des mails (IMAP, lecture seule) : l'identifiant et le mot de passe sont des {{NOM}}.
async function mail(req, res) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return reply(res, 400, "corps JSON attendu");
  }
  const [hostText, portText] = String(body.server ?? "").toLowerCase().split(":");
  const host = hostText;
  const port = Number(portText || 993);
  if (!host) return reply(res, 400, 'server : le serveur IMAP, ex. "imap.example.com:993" (connexion chiffrée)');
  if (port === 143) return reply(res, 400, "connexion non chiffrée refusée : utilise le port 993");
  const used = new Set();
  const user = await substitute(String(body.user ?? ""), used);
  const password = await substitute(String(body.password ?? ""), used);
  if (!used.size) return reply(res, 400, "user et password doivent être des {{NOM}} du coffre, pas des valeurs");
  const reserved = gatewayOnly();
  for (const name of used) {
    if (reserved.has(name)) {
      throw Object.assign(new Error(reservedReason(name)), { status: 403, denied: true, secret: name });
    }
    const secret = vault.secrets[name];
    if (!allowedFor(secret, host, port)) {
      log("net.denied", { secret: name, host, port, error: "serveur non autorisé pour ce secret" });
      return reply(res, 403, `le secret ${name} n'a pas le droit d'aller vers ${host}:${port} (autorisé : ${secret.hosts.join(", ")})`);
    }
  }
  const named = [...used].some((name) => vault.secrets[name].hosts.some((p) => !p.startsWith("*") && matches(p, host, port)));
  const address = await resolveAllowed(host, port, named);
  const result = await readMail({ host, port, address, user, password, action: body.action, folder: body.folder, query: body.query ?? {}, uids: body.uids ?? [], limit: body.limit });
  log("mail.read", { host, action: body.action, folder: body.folder ?? "INBOX", count: result.messages?.length ?? result.folders?.length ?? 0 });
  return reply(res, 200, result);
}

// --- Aiguillage ---------------------------------------------------------------------------------

async function onRequest(req, res) {
  try {
    // Proxy sortant en HTTP clair (URL absolue) : pas de secrets ici.
    if (/^https?:\/\//i.test(req.url ?? "")) {
      const target = new URL(req.url);
      const port = Number(target.port || 80);
      const app = await proxyCaller(req, target.hostname.toLowerCase(), port);
      const address = await resolveAllowed(target.hostname, port, !!app?.named);
      log("net.out", { method: req.method, host: target.hostname, port, ...(app ? { app: app.name } : {}) });
      const headers = {};
      for (const [name, value] of Object.entries(req.headers)) if (!HOP.has(name)) headers[name] = value;
      return forward(req, res, target, headers, address);
    }
    const url = new URL(req.url ?? "/", "http://vault");
    const [, first, ...rest] = url.pathname.split("/");
    // dot-outils ne parle au coffre que par sa porte (le relais et les passerelles sont au dot).
    if (await fromOutils(req) && !(first === "_vault" && rest[0] === "outils")) return reply(res, 403, "dot-outils : seulement /_vault/outils/…");
    if (first === "https" || first === "http") return await relay(req, res, first, rest, url.search);
    if (first === "model") return await modelGateway(req, res, rest[0], rest.slice(1), url.search);
    if (first === "telegram") return await telegramGateway(req, res, rest, url.search);
    if (first === "_vault") return await control(req, res, rest.join("/"));
    return reply(
      res,
      200,
      [
        "dot-vault — tes secrets, sans leurs valeurs.",
        "",
        "Relais : http://dot-vault:8080/https/<serveur>/<chemin> (ou /http/…), avec {{NOM}} dans l'adresse, les en-têtes",
        "         ou un corps JSON / formulaire / texte (POST, PUT… avec l'en-tête x-vault-body: fill),",
        "         et {{basic:USER:PASS}} pour un en-tête Authorization: Basic.",
        "         Un secret en lecture seule n'accepte que GET/HEAD : pour un login en POST, demande-le avec \"readOnly\": false.",
        "Le modèle et Telegram passent par leurs passerelles (/model/…, /telegram/…) : leurs clés ne se placent pas.",
        "Secrets : GET http://dot-vault:8080/_vault/secrets",
        "Demander un secret : POST http://dot-vault:8080/_vault/request",
        'Élargir un secret à d\'autres serveurs : POST http://dot-vault:8080/_vault/extend {"secrets": ["NOM"], "hosts": ["…"], "purpose": "…"}',
        'Lire des mails (IMAP, lecture seule) : POST http://dot-vault:8080/_vault/mail',
        '  {"server": "imap.example.com:993", "user": "{{MAIL_USER}}", "password": "{{MAIL_PASSWORD}}", "action": "folders|search|fetch",',
        '   "folder": "INBOX", "query": {"since": "2026-10-23", "from": "…", "subject": "…", "text": "…", "unseen": true}, "limit": 20, "uids": [123]}',
        '  {"secrets": [{"name": "SERVICE_USER", "label": "Identifiant du service"}], "hosts": ["*.example.com"], "readOnly": true, "purpose": "…"}',
        "",
        "Secrets disponibles :",
        ...Object.entries(vault.secrets).filter(([, s]) => filled(s)).map(([n, s]) => `- ${n} → ${s.app ? `app ${appsOf(s).join(", ")}` : s.hosts.join(", ")}${s.readOnly ? " (lecture seule)" : ""}`),
      ].join("\n"),
    );
  } catch (error) {
    log(error.denied ? "net.denied" : "net.error", { method: req.method, url: String(req.url).replace(PLACEHOLDER, "{{…}}").slice(0, 200), secret: error.secret, error: error.message });
    if (!res.headersSent) reply(res, error.status ?? 502, error.message);
    else res.end();
  }
}

load();
const server = http.createServer(onRequest);
server.on("connect", onConnect);
server.headersTimeout = 0;
server.requestTimeout = 0; // les réponses en flux (modèles, long polling Telegram) peuvent être longues
server.listen(PORT, "0.0.0.0", () => {
  log("vault.start", { port: PORT, secrets: Object.keys(vault.secrets), allow: vault.allow, pending: pending?.id });
  // Une demande en cours avant le redémarrage : on la reprend (ou on la clôt si elle a expiré).
  if (pending) (expired() ? finish("expired") : ask(true)).catch(() => {});
});
setInterval(() => expired() && finish("expired").catch(() => {}), 60_000).unref();
// Ce qui attend ta décision depuis trop longtemps est jeté.
setInterval(() => {
  for (const e of quarantine.expire(HELD_DAYS)) log("injection.expired", { id: e.id, tool: e.tool ?? e.kind });
}, 3600_000).unref();
// Les vulnérabilités des apps en service : une première fois peu après le démarrage, puis chaque jour.
setTimeout(() => dailyVulnerabilities().catch(() => {}), 5 * 60_000).unref();
setInterval(() => dailyVulnerabilities().catch(() => {}), 24 * 3600_000).unref();
// Le gardien : référence prise au démarrage, puis comparaison régulière.
try {
  guard.start();
} catch (error) {
  log("injection.guard", { error: error.message });
}
setInterval(() => {
  try {
    guard.check();
  } catch (error) {
    log("injection.guard", { error: error.message });
  }
}, GUARD_MS).unref();
// La personne peut écrire dans le fichier à tout moment : il est relu dès qu'il change.
setInterval(() => reload().catch((error) => log("vault.config.error", { error: error.message })), Number(process.env.VAULT_RELOAD_MS ?? 2000)).unref();

// Porte d'administration, pour la personne depuis sa machine (./dot chat, ./dot secret) : elle
// n'écoute que sur l'interface interne du coffre, que le dot ne peut pas joindre. La machine y
// accède en entrant dans le conteneur du coffre. Une réponse n'y passe jamais par les fichiers du dot.
const ADMIN_PORT = Number(process.env.VAULT_ADMIN_PORT ?? 8081);
http
  .createServer(async (req, res) => {
    try {
      if (expired()) await finish("expired");
      if (req.method === "GET" && req.url === "/pending") return reply(res, 200, { pending: question() });
      if (req.method === "POST" && req.url === "/answer") {
        const body = await readBody(req);
        if (!pending || body.id !== pending.id) return reply(res, 409, { message: "Cette demande n'est plus en cours.", pending: question() });
        const message = await answer(String(body.text ?? "").trim());
        return reply(res, 200, { message, pending: question() });
      }
      // Ce qui a été mis de côté pendant une session exposée, et ta décision.
      if (req.method === "GET" && req.url === "/apps") return reply(res, 200, { apps: apps.list() });
      if (req.method === "POST" && req.url === "/apps/remove") {
        const body = await readBody(req).catch(() => ({}));
        const ok = apps.remove(String(body.name ?? ""));
        if (ok) log("app.removed", { app: body.name, by: "personne" });
        return reply(res, ok ? 200 : 404, { message: ok ? `App « ${body.name} » coupée : elle s'arrête, et ne repartira que sur une nouvelle demande du dot, relue.` : "Pas d'app à ce nom." });
      }
      if (req.method === "GET" && req.url === "/held") return reply(res, 200, { held: quarantine.list().map((e) => ({ ...e, files: quarantine.files(e) })), exposed: guard.open() });
      if (req.method === "POST" && req.url === "/held/decide") {
        const body = await readBody(req);
        try {
          return reply(res, 200, { message: await decide(String(body.id ?? ""), body.accept === true) });
        } catch (error) {
          return reply(res, error.status ?? 500, { message: error.message });
        }
      }
      return reply(res, 404, "GET /pending, POST /answer, GET /held, POST /held/decide");
    } catch (error) {
      reply(res, 500, error.message);
    }
  })
  .listen(ADMIN_PORT, "127.0.0.1");

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => (log("vault.stop"), process.exit(0)));
