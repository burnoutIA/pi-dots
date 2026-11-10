// L'app agenda, livrée avec l'image : dans le cadre, et de bout en bout contre un faux serveur CalDAV,
// un faux proxy du coffre (identité de l'app) et une fausse porte de secrets.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const src = process.env.DOT_SRC ?? "/src";
const { checkApp } = await import(`${src}/vault/appframe.mjs`);
const dir = mkdtempSync(join(tmpdir(), "dot-app-agenda-"));

test("l'app agenda respecte le cadre", () => {
  const r = checkApp(`${src}/apps/agenda`, { name: "agenda" });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(Object.keys(r.manifest.functions), ["agendas", "evenements"]);
});

const AUTH = `Basic ${Buffer.from("moi@exemple.net:mdp-agenda").toString("base64")}`;
const ms = (body) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`;
const today = new Date();
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, "");
const tomorrow = new Date(today.getTime() + 86_400_000);
const ICAL = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT", `DTSTART;TZID=Europe/Paris:${ymd(tomorrow)}T090000`, `DTEND;TZID=Europe/Paris:${ymd(tomorrow)}T100000`, "SUMMARY:Dentiste\\, contrôle", "LOCATION:Rue de la Paix", "END:VEVENT",
  "BEGIN:VEVENT", `DTSTART;VALUE=DATE:${ymd(today)}`, "RRULE:FREQ=WEEKLY", "SUMMARY:Origine récurrente", "END:VEVENT",
  "BEGIN:VEVENT", `DTSTART;VALUE=DATE:${ymd(today)}`, `DTEND;VALUE=DATE:${ymd(tomorrow)}`, "SUMMARY:Marché", "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");
const seen = [];
let caldav;
let proxy;
let door;
before(async () => {
  caldav = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      if (req.headers.authorization !== AUTH) return res.writeHead(401).end();
      res.writeHead(207, { "content-type": "application/xml" });
      if (req.method === "PROPFIND" && req.url === "/") return res.end(ms(`<d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/p/</d:href></d:current-user-principal></d:prop></d:propstat></d:response>`));
      if (req.method === "PROPFIND" && req.url === "/p/") return res.end(ms(`<d:response><d:href>/p/</d:href><d:propstat><d:prop><C:calendar-home-set><d:href>/cal/</d:href></C:calendar-home-set></d:prop></d:propstat></d:response>`));
      if (req.method === "PROPFIND" && req.url === "/cal/") {
        return res.end(ms(
          `<d:response><d:href>/cal/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>` +
          `<d:response><d:href>/cal/perso/</d:href><d:propstat><d:prop><d:displayname>Perso</d:displayname><d:resourcetype><d:collection/><C:calendar/></d:resourcetype></d:prop></d:propstat></d:response>` +
          `<d:response><d:href>/cal/inbox/</d:href><d:propstat><d:prop><d:displayname>Boîte</d:displayname><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`,
        ));
      }
      if (req.method === "REPORT" && req.url === "/cal/perso/") return res.end(ms(`<d:response><d:href>/cal/perso/1.ics</d:href><d:propstat><d:prop><C:calendar-data>${ICAL.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</C:calendar-data></d:prop></d:propstat></d:response>`));
      res.writeHead(400).end();
    });
  });
  await new Promise((r) => caldav.listen(0, "127.0.0.1", r));
  // Le proxy du coffre (HTTP) : l'identité de l'app, vers caldav.test seulement.
  proxy = http.createServer((req, res) => {
    const target = new URL(req.url);
    if (req.headers["proxy-authorization"] !== `Basic ${Buffer.from("app-agenda:identite").toString("base64")}` || target.hostname !== "caldav.test") return res.writeHead(403).end("refusé");
    const headers = { ...req.headers };
    delete headers["proxy-authorization"];
    const up = http.request({ host: "127.0.0.1", port: caldav.address().port, method: req.method, path: target.pathname + target.search, headers }, (r) => (res.writeHead(r.statusCode, r.headers), r.pipe(res)));
    req.pipe(up);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  door = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer porte") return res.writeHead(401).end();
    const values = { AGENDA_USER: "moi@exemple.net", AGENDA_PASSWORD: "mdp-agenda" };
    const name = req.url.replace("/secret/", "");
    return name in values ? res.end(values[name]) : res.writeHead(403).end();
  });
  await new Promise((r) => door.listen(0, "127.0.0.1", r));
  cpSync(`${src}/apps/agenda`, join(dir, "app"), { recursive: true });
  writeFileSync(join(dir, "app", "config.json"), JSON.stringify({ server: `http://caldav.test:${caldav.address().port}`, home: "", user: "AGENDA_USER", password: "AGENDA_PASSWORD" }));
});
after(() => {
  caldav?.close();
  proxy?.close();
  door?.close();
});

async function session() {
  const p = `http://app-agenda:identite@127.0.0.1:${proxy.address().port}`;
  const child = spawn("python3", ["server.py"], {
    cwd: join(dir, "app"),
    env: { PATH: process.env.PATH, HTTP_PROXY: p, HTTPS_PROXY: p, http_proxy: p, NO_PROXY: "localhost,127.0.0.1", DOT_SECRETS_URL: `http://127.0.0.1:${door.address().port}/secret`, DOT_APP_TOKEN: "porte", TZ: "Europe/Paris" },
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

test("de bout en bout : découverte, calendriers, événements (récurrence d'origine écartée), en lecture seule et par le coffre", async () => {
  const s = await session();
  try {
    assert.equal((await s.rpc("initialize", { protocolVersion: "2025-06-18" })).result.serverInfo.name, "dot-app-agenda");
    assert.deepEqual(await s.tool("agendas"), ["Perso"], "seuls les calendriers, pas la boîte de réception");
    const r = await s.tool("evenements", { jours: 3 });
    assert.deepEqual(r.evenements.map((e) => [e.titre, e.quand, e.lieu, e.calendrier]), [
      ["Marché", "journée entière", "", "Perso"],
      ["Dentiste, contrôle", "09:00–10:00", "Rue de la Paix", "Perso"],
    ]);
    const report = seen.find((x) => x.method === "REPORT").body;
    assert.match(report, /<C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="\d{8}T000000Z"/, "le time-range imbriqué, dates au format de base");
    assert.match(report, /<C:expand /);
    assert.ok(seen.every((x) => ["PROPFIND", "REPORT"].includes(x.method)), "rien que des lectures");
    assert.match((await s.tool("evenements", { calendrier: "Inconnu" })).error, /introuvable ; disponibles : Perso/);
  } finally {
    s.close();
  }
});
