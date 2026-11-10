// dot-outils — fait tourner les apps du dot, hors de sa portée (voir docs/secrets-apps.md).
//
// Une app est un serveur MCP en stdio, écrit par le dot puis mis en service par le coffre, qui en garde
// une copie figée (.apps/<nom>/, monté ici en lecture seule). Ce superviseur :
//
//   - demande au coffre les apps actives, et fait tourner chacune telle qu'elle a été vérifiée
//     (empreinte), construite à partir de ses sources (npm ci, pip) ;
//   - lui ouvre une seule porte pour ses secrets (DOT_SECRETS_URL) : il les demande au coffre, qui ne
//     donne que ceux de son manifeste. Ils ne sont jamais dans son environnement ;
//   - la fait sortir par le coffre avec son identité (HTTPS_PROXY) : vers ses serveurs, et rien d'autre ;
//   - la sert au dot en MCP (HTTP) : http://dot-outils:8090/<nom>/mcp, réponses masquées (une valeur de
//     ses secrets qui s'y retrouverait est remplacée par son nom).

import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fingerprint } from "../vault/appframe.mjs";

const VAULT = (process.env.DOT_VAULT ?? "http://dot-vault:8080").replace(/\/$/, "");
const PROXY_HOST = process.env.OUTILS_PROXY_HOST ?? new URL(VAULT).host;
const TOKEN = process.env.OUTILS_TOKEN ?? "";
const APPS = process.env.OUTILS_APPS ?? "/apps";
const WORK = process.env.OUTILS_WORK ?? join(homedir(), "outils"); // reconstruit à chaque démarrage
const LOGS = process.env.OUTILS_LOGS ?? "/logs";
const PORT = Number(process.env.OUTILS_PORT ?? 8090);
const DOOR_PORT = Number(process.env.OUTILS_DOOR_PORT ?? 8091);
const POLL_MS = Number(process.env.OUTILS_POLL_MS ?? 10_000);
const CALL_MS = Number(process.env.OUTILS_CALL_MS ?? 120_000);
const BUILD_MS = 10 * 60_000;
const RETRY_MS = Number(process.env.OUTILS_RETRY_MS ?? 10 * 60_000);

function day(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function log(type, data = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), role: "outils", type, ...data });
  try {
    mkdirSync(LOGS, { recursive: true });
    appendFileSync(join(LOGS, `${day()}.jsonl`), line + "\n");
  } catch {}
  console.log(line);
}

const identity = (kind, name) => createHmac("sha256", TOKEN).update(`${kind}:${name}`).digest("hex");
const proxyFor = (kind, name) => `http://${kind}-${name}:${identity(kind, name)}@${PROXY_HOST}`;

async function fromVault(path) {
  const res = await fetch(`${VAULT}${path}`, { headers: { "x-outils-token": TOKEN }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw Object.assign(new Error(`coffre : ${res.status} ${(await res.text()).slice(0, 200)}`), { status: res.status });
  return res;
}

// --- Masquage ---------------------------------------------------------------------------------------

// Les formes sous lesquelles une valeur peut se retrouver dans une réponse JSON.
function masker(secrets) {
  const pairs = [];
  for (const [name, value] of secrets) {
    for (const form of new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), Buffer.from(value).toString("base64")])) {
      if (form.length >= 4) pairs.push([form, `[secret ${name} masqué]`]);
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  return (text) => {
    for (const [form, label] of pairs) text = text.split(form).join(label);
    return text;
  };
}

// --- Les apps -------------------------------------------------------------------------------------

const running = new Map(); // nom → état
const failed = new Map(); // nom → { hash, at } : pas de nouvel essai avant RETRY_MS

function run(cmd, args, opts, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const keep = (c) => (out = (out + c).slice(-4000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (e) => (clearTimeout(timer), reject(e)));
    child.on("close", (code) => (clearTimeout(timer), code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(" ")} : code ${code}\n${out.slice(-1500)}`))));
  });
}

// Construite une fois par empreinte, dans un dossier à elle (marqué .built quand c'est fini).
async function build(app) {
  const src = join(APPS, app.name, "src");
  if (fingerprint(src) !== app.hash) throw new Error("la copie de l'app ne correspond pas à son empreinte");
  const dir = join(WORK, `${app.name}-${app.hash.slice(0, 16)}`);
  if (existsSync(join(dir, ".built"))) return dir;
  rmSync(dir, { recursive: true, force: true });
  cpSync(src, dir, { recursive: true });
  mkdirSync(join(dir, ".home"), { recursive: true });
  const proxy = proxyFor("build", app.name);
  const env = { PATH: process.env.PATH, HOME: join(dir, ".home"), HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: "localhost,127.0.0.1", npm_config_cache: join(dir, ".home", ".npm"), PIP_DISABLE_PIP_VERSION_CHECK: "1" };
  const has = (f) => existsSync(join(dir, f));
  try {
    if (has("Cargo.toml") || has("go.mod")) throw new Error("Rust et Go ne sont pas encore pris en charge par dot-outils (Node et Python le sont)");
    if (has("package-lock.json")) await run("npm", ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"], { cwd: dir, env }, BUILD_MS);
    if (has("requirements.txt")) {
      await run("python3", ["-m", "venv", ".venv"], { cwd: dir, env }, BUILD_MS);
      await run(join(dir, ".venv", "bin", "pip"), ["install", "--no-deps", "-r", "requirements.txt"], { cwd: dir, env }, BUILD_MS);
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  appendFileSync(join(dir, ".built"), new Date().toISOString() + "\n");
  return dir;
}

async function secretValue(app, name) {
  const res = await fromVault(`/_vault/outils/secret?app=${encodeURIComponent(app)}&name=${encodeURIComponent(name)}`);
  return res.text();
}

async function start(app) {
  const dir = await build(app);
  const state = { ...app, dir, child: null, pending: new Map(), nextId: 1, buf: "", ready: null, init: null, secrets: new Map(), mask: (t) => t, door: randomBytes(24).toString("hex"), stopping: false };
  // Ses secrets sont lus d'avance : pour masquer ses réponses, même s'il ne les a pas encore demandés.
  for (const name of app.secrets) state.secrets.set(name, await secretValue(app.name, name));
  state.mask = masker(state.secrets);
  const [cmd, ...args] = app.run;
  const proxy = proxyFor("app", app.name);
  const path = [join(dir, ".venv", "bin"), join(dir, "node_modules", ".bin"), process.env.PATH].join(":");
  const child = spawn(cmd, args, {
    cwd: dir,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: path,
      HOME: join(dir, ".home"),
      LANG: "C.UTF-8",
      ...(process.env.TZ ? { TZ: process.env.TZ } : {}), // l'heure de la personne (un agenda, des dates)
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
      NO_PROXY: "localhost,127.0.0.1",
      NODE_USE_ENV_PROXY: "1",
      DOT_APP: app.name,
      DOT_SECRETS_URL: `http://127.0.0.1:${DOOR_PORT}/secret`,
      DOT_APP_TOKEN: state.door,
    },
  });
  state.child = child;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    state.buf += chunk;
    let i;
    while ((i = state.buf.indexOf("\n")) >= 0) {
      const line = state.buf.slice(0, i).trim();
      state.buf = state.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // une ligne qui n'est pas du JSON-RPC : ignorée
      }
      const waiting = msg.id !== undefined ? state.pending.get(msg.id) : null;
      if (waiting) {
        state.pending.delete(msg.id);
        clearTimeout(waiting.timer);
        waiting.resolve(msg);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    for (const line of chunk.split("\n").filter(Boolean).slice(0, 20)) log("app.stderr", { app: app.name, text: state.mask(line).slice(0, 300) });
  });
  child.stdin.on("error", () => {});
  child.on("exit", (code, signal) => {
    for (const w of state.pending.values()) (clearTimeout(w.timer), w.resolve({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "l'app s'est arrêtée" } }));
    state.pending.clear();
    if (running.get(app.name) === state) running.delete(app.name);
    if (!state.stopping) {
      log("app.exit", { app: app.name, code, signal });
      failed.set(app.name, { hash: app.hash, at: Date.now() - RETRY_MS + 30_000 }); // nouvel essai dans 30 s
    }
  });
  running.set(app.name, state);
  // Le dot a plusieurs clients MCP (la conversation, chaque run) : l'app n'est initialisée qu'une fois.
  const init = await call(state, { jsonrpc: "2.0", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "dot-outils", version: "1" } } });
  if (init.error) throw new Error(`initialize : ${init.error.message}`);
  send(state, { jsonrpc: "2.0", method: "notifications/initialized" });
  state.init = init.result;
  log("app.start", { app: app.name, hash: app.hash.slice(0, 12), server: init.result?.serverInfo?.name });
  return state;
}

function send(state, msg) {
  state.child.stdin.write(JSON.stringify(msg) + "\n");
}
function call(state, msg) {
  const id = state.nextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      resolve({ jsonrpc: "2.0", id, error: { code: -32001, message: `pas de réponse de l'app en ${CALL_MS / 1000} s` } });
    }, CALL_MS);
    state.pending.set(id, { resolve, timer });
    send(state, { ...msg, id });
  });
}

function stop(name) {
  const state = running.get(name);
  if (!state) return;
  state.stopping = true;
  running.delete(name);
  state.child?.kill("SIGTERM");
  setTimeout(() => state.child?.kill("SIGKILL"), 5000).unref();
  log("app.stop", { app: name });
}

let syncing = false;
async function sync() {
  if (syncing) return;
  syncing = true;
  try {
    const { apps } = await (await fromVault("/_vault/outils/apps")).json();
    const wanted = new Map(apps.map((a) => [a.name, a]));
    for (const [name, state] of running) if (wanted.get(name)?.hash !== state.hash) stop(name);
    for (const app of apps) {
      if (running.has(app.name)) continue;
      const f = failed.get(app.name);
      if (f && f.hash === app.hash && Date.now() - f.at < RETRY_MS) continue;
      try {
        await start(app);
        failed.delete(app.name);
      } catch (error) {
        stop(app.name);
        failed.set(app.name, { hash: app.hash, at: Date.now() });
        log("app.failed", { app: app.name, error: String(error?.message ?? error).slice(0, 1500) });
      }
    }
  } catch (error) {
    log("outils.vault", { error: String(error?.message ?? error).slice(0, 300) });
  } finally {
    syncing = false;
  }
}

// --- La porte des secrets, pour les apps (sur la machine de dot-outils seulement) -------------------

const door = http.createServer(async (req, res) => {
  const state = [...running.values()].find((s) => `Bearer ${s.door}` === req.headers.authorization);
  const name = decodeURIComponent(new URL(req.url, "http://door").pathname.replace(/^\/secret\//, ""));
  if (!state) return res.writeHead(401).end("DOT_APP_TOKEN attendu (en-tête Authorization: Bearer)\n");
  if (!state.secrets.has(name)) return res.writeHead(403).end(`${name} : pas un secret du manifeste de ${state.name}\n`);
  try {
    const value = await secretValue(state.name, name); // relu à chaque fois : une valeur changée par la personne suit
    if (value !== state.secrets.get(name)) {
      state.secrets.set(name, value);
      state.mask = masker(state.secrets);
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end(value);
  } catch (error) {
    res.writeHead(error.status === 403 ? 403 : 502).end(`${error.message}\n`);
  }
});

// --- Les apps, servies au dot en MCP (streamable HTTP, réponses JSON) -------------------------------

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 4 * 1024 * 1024) throw new Error("requête trop grosse");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function handle(state, msg) {
  if (msg.method === "initialize") return { jsonrpc: "2.0", id: msg.id, result: state.init };
  if (msg.id === undefined) {
    if (msg.method !== "notifications/initialized") send(state, msg);
    return null;
  }
  const reply = await call(state, msg);
  return { ...reply, id: msg.id };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://outils");
  const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.method === "GET" && url.pathname === "/apps") {
    return json(200, { apps: [...running.values()].filter((s) => s.init).map((s) => ({ name: s.name, description: s.description, functions: s.functions, hash: s.hash, url: `/${s.name}/mcp` })) });
  }
  const m = /^\/([a-z][a-z0-9-]{0,39})\/mcp$/.exec(url.pathname);
  const state = m && running.get(m[1]);
  if (!state?.init) return json(404, { error: m ? `app ${m[1]} : pas en marche` : "GET /apps, POST /<app>/mcp" });
  if (req.method === "DELETE") return res.writeHead(200).end();
  if (req.method !== "POST") return res.writeHead(405, { allow: "POST, DELETE" }).end();
  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: String(error.message) } });
  }
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map((msg) => handle(state, msg)))).filter(Boolean);
  if (!replies.length) return res.writeHead(202).end();
  res.writeHead(200, { "content-type": "application/json" });
  res.end(state.mask(JSON.stringify(batch ? replies : replies[0])));
});

if (!TOKEN) {
  log("outils.error", { error: "OUTILS_TOKEN manquant : dot-outils ne peut pas parler au coffre" });
  process.exit(1);
}
mkdirSync(WORK, { recursive: true });
door.listen(DOOR_PORT, "127.0.0.1");
server.listen(PORT, "0.0.0.0", () => log("outils.start", { port: PORT }));
sync();
setInterval(sync, POLL_MS).unref();
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => (([...running.keys()].forEach(stop)), setTimeout(() => process.exit(0), 300)));
