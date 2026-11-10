// L'app mail, livrée avec l'image : dans le cadre, et de bout en bout contre un faux serveur IMAP
// (TLS), un faux proxy du coffre (tunnel CONNECT, identité de l'app) et une fausse porte de secrets.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";

const src = process.env.DOT_SRC ?? "/src";
const { checkApp } = await import(`${src}/vault/appframe.mjs`);
const dir = mkdtempSync(join(tmpdir(), "dot-app-mail-"));

test("l'app mail respecte le cadre", () => {
  const r = checkApp(`${src}/apps/mail`, { name: "mail" });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(Object.keys(r.manifest.functions), ["dossiers", "chercher", "lire"]);
  assert.ok(r.chars < 20_000, `${r.chars} caractères`);
});

// --- Faux serveur IMAP -----------------------------------------------------------------------------
const MAILS = {
  1: "From: Alice <alice@exemple.net>\r\nTo: moi@exemple.net\r\nSubject: =?UTF-8?B?w4l0w6k=?=\r\nDate: Mon, 9 Nov 2026 10:00:00 +0100\r\nMessage-ID: <1@x>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nBonjour, voici le compte rendu.\r\n",
  2: "From: Bob <bob@exemple.net>\r\nTo: moi@exemple.net\r\nSubject: Facture\r\nDate: Tue, 10 Nov 2026 09:00:00 +0100\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nCi-joint.\r\n--b\r\nContent-Type: application/pdf; name=f.pdf\r\nContent-Disposition: attachment; filename=f.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0=\r\n--b--\r\n",
};
const commands = [];
let imap;
let proxy;
let door;
let ready = true;
const tunnels = [];
before(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-subj", "/CN=imap.test", "-addext", "subjectAltName=DNS:imap.test", "-days", "1"], { stdio: "ignore" });
  imap = tls.createServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) }, (s) => {
    s.write("* OK prêt\r\n");
    let buf = "";
    s.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [tag, ...rest] = line.split(" ");
        const cmd = rest.join(" ");
        commands.push(cmd.replace(/"[^"]*" "[^"]*"$/, '"…" "…"'));
        if (/^LOGIN /.test(cmd)) s.write(cmd === 'LOGIN "moi@exemple.net" "mdp-secret"' ? `${tag} OK\r\n` : `${tag} NO identifiants\r\n`);
        else if (/^LIST/.test(cmd)) s.write(`* LIST () "/" "INBOX"\r\n* LIST () "/" "&AMk-t&AOk-"\r\n${tag} OK\r\n`);
        else if (/^EXAMINE/.test(cmd)) s.write(`${tag} OK [READ-ONLY]\r\n`);
        else if (/^UID SEARCH/.test(cmd)) s.write(`* SEARCH 1 2\r\n${tag} OK\r\n`);
        else if (/^UID FETCH/.test(cmd)) {
          const uids = cmd.split(" ")[2].split(",");
          const headers = /HEADER\.FIELDS/.test(cmd);
          for (const u of uids) {
            const raw = headers ? MAILS[u].split("\r\n\r\n")[0] + "\r\n" : MAILS[u];
            s.write(`* ${u} FETCH (UID ${u} FLAGS (${u === "1" ? "\\Seen" : ""}) INTERNALDATE "09-Nov-2026 10:00:00 +0100" RFC822.SIZE ${MAILS[u].length} BODY[] {${Buffer.byteLength(raw)}}\r\n${raw})\r\n`);
          }
          s.write(`${tag} OK\r\n`);
        } else if (/^LOGOUT/.test(cmd)) s.end(`* BYE\r\n${tag} OK\r\n`);
        else s.write(`${tag} BAD\r\n`);
      }
    });
    s.on("error", () => {});
  });
  await new Promise((r) => imap.listen(0, "127.0.0.1", r));
  // Le proxy du coffre : un tunnel, avec l'identité de l'app, vers imap.test seulement.
  proxy = http.createServer((_req, res) => res.writeHead(405).end());
  proxy.on("connect", (req, client) => {
    tunnels.push({ target: req.url, auth: req.headers["proxy-authorization"] });
    if (req.headers["proxy-authorization"] !== `Basic ${Buffer.from("app-mail:identite").toString("base64")}` || !req.url.startsWith("imap.test:")) return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const up = net.connect(imap.address().port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      up.pipe(client);
      client.pipe(up);
    });
    client.on("error", () => up.destroy());
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  door = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer porte") return res.writeHead(401).end();
    const values = { MAIL_USER: "moi@exemple.net", MAIL_PASSWORD: "mdp-secret" };
    const name = req.url.replace("/secret/", "");
    return name in values ? res.end(values[name]) : res.writeHead(403).end();
  });
  await new Promise((r) => door.listen(0, "127.0.0.1", r));
  // L'app, construite comme dans dot-outils (npm ci, sans scripts).
  cpSync(`${src}/apps/mail`, join(dir, "app"), { recursive: true });
  writeFileSync(join(dir, "app", "config.json"), JSON.stringify({ server: `imap.test:${imap.address().port}`, user: "MAIL_USER", password: "MAIL_PASSWORD" }));
  try {
    execFileSync("npm", ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"], { cwd: join(dir, "app"), stdio: "ignore", timeout: 120_000 });
  } catch {
    ready = false; // pas de registre npm joignable : le test de bout en bout est sauté
  }
});
after(() => {
  imap?.close();
  proxy?.close();
  door?.close();
});

async function session() {
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: join(dir, "app"),
    env: { PATH: process.env.PATH, HTTPS_PROXY: `http://app-mail:identite@127.0.0.1:${proxy.address().port}`, DOT_SECRETS_URL: `http://127.0.0.1:${door.address().port}/secret`, DOT_APP_TOKEN: "porte", NODE_EXTRA_CA_CERTS: join(dir, "cert.pem") },
    stdio: ["pipe", "pipe", "inherit"],
  });
  let buf = "";
  const waiting = new Map();
  child.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(m.id)?.(m);
    }
  });
  let id = 0;
  const rpc = (method, params) => new Promise((resolve) => (waiting.set(++id, resolve), child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")));
  const tool = async (name, args = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return r.result.isError ? { error: r.result.content[0].text } : JSON.parse(r.result.content[0].text);
  };
  return { rpc, tool, close: () => child.kill() };
}

test("de bout en bout : dossiers, recherche, lecture décodée, en lecture seule et par le tunnel du coffre", async (t) => {
  if (!ready) return t.skip("registre npm injoignable");
  const s = await session();
  try {
    const init = await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.result.serverInfo.name, "dot-app-mail");
    assert.deepEqual((await s.rpc("tools/list")).result.tools.map((x) => x.name), ["dossiers", "chercher", "lire"]);
    assert.deepEqual(await s.tool("dossiers"), ["INBOX", "Été"], "les noms IMAP (UTF-7 modifié) sont décodés");
    assert.equal((await s.tool("chercher", { dossier: "Été" })).dossier, "Été");
    assert.ok(commands.includes('EXAMINE "&AMk-t&AOk-"'), "et recodés pour le serveur");
    const found = await s.tool("chercher", { depuis: "2026-11-01", non_lus: true });
    assert.equal(found.total, 2);
    assert.deepEqual(found.messages.map((m) => [m.uid, m.de, m.sujet, m.lu]), [[2, "Bob <bob@exemple.net>", "Facture", false], [1, "Alice <alice@exemple.net>", "Été", true]]);
    const [mail] = (await s.tool("lire", { uids: [2] })).messages;
    assert.equal(mail.texte, "Ci-joint.");
    assert.deepEqual(mail.pieces_jointes, [{ nom: "f.pdf", type: "application/pdf", taille: 5 }]);
    assert.ok(commands.some((c) => /^UID SEARCH SINCE 1-Nov-2026 UNSEEN$/.test(c)), commands.join(" | "));
    assert.ok(commands.every((c) => !/^(STORE|COPY|MOVE|EXPUNGE|APPEND|SELECT)/.test(c)), "aucune commande d'écriture");
    assert.ok(commands.filter((c) => /^UID FETCH/.test(c)).every((c) => /BODY\.PEEK/.test(c)), "rien n'est marqué comme lu");
    assert.ok(tunnels.every((x) => x.target.startsWith("imap.test:")), "tout passe par le tunnel du coffre");
  } finally {
    s.close();
  }
});

test("un serveur refusé par le coffre, ou de mauvais identifiants : une erreur claire, pas un plantage", async (t) => {
  if (!ready) return t.skip("registre npm injoignable");
  const cfg = join(dir, "app", "config.json");
  const good = readFileSync(cfg, "utf8");
  writeFileSync(cfg, JSON.stringify({ server: "ailleurs.test:993", user: "MAIL_USER", password: "MAIL_PASSWORD" }));
  let s = await session();
  try {
    assert.match((await s.tool("dossiers")).error, /le coffre refuse la connexion à ailleurs\.test:993/);
  } finally {
    s.close();
  }
  writeFileSync(cfg, good.replace("MAIL_PASSWORD", "MAIL_USER"));
  s = await session();
  try {
    assert.match((await s.tool("dossiers")).error, /le serveur a refusé/);
  } finally {
    s.close();
    writeFileSync(cfg, good);
  }
});
