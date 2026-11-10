// Les apps du dot, vues du coffre (voir docs/secrets-apps.md).
//
// Le dot écrit une app dans son dossier (state/apps/<nom>/) et demande sa mise en service. Le coffre
// vérifie le cadre, puis en garde une copie figée, avec son empreinte, à la racine du dossier du dot
// (.apps/<nom>/), hors de sa portée : c'est cette copie, et elle seule, que dot-outils fait tourner.
// Une modification par le dot n'a d'effet qu'à une nouvelle demande, qui repasse par le cadre.
//
// Une demande est d'abord une candidate (.apps/<nom>.candidate/), relue par un agent (review.mjs). Un
// avis favorable la met en service (.apps/<nom>/) ; jusque-là, la version précédente continue de
// tourner. Une app en service est active quand chacun de ses secrets est rempli dans le fichier du
// dot et rattaché à elle (`app: <nom>`) : c'est le geste de la personne qui vaut accord.

import { createHmac, timingSafeEqual } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkApp, fingerprint } from "./appframe.mjs";

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
// Les apps d'un secret : `app: mail` ou `app: [mail, agenda]` (le même mot de passe pour deux services).
export const appsOf = (secret) => (secret?.app === undefined ? [] : [secret.app].flat().map(String));

export function createApps({ root, store, token = () => "", maxChars = () => undefined, secrets = () => ({}), now = () => new Date() }) {
  const readJson = (f) => {
    try {
      return JSON.parse(readFileSync(f, "utf8"));
    } catch {
      return null;
    }
  };
  const recordOf = (name) => (NAME.test(name) ? readJson(join(store, name, "app.json")) : null);
  const candidateOf = (name) => (NAME.test(name) ? readJson(join(store, `${name}.candidate`, "app.json")) : null);

  // Un secret d'une app : rattaché à elle, et rempli.
  const filled = (s) => !!s && (!!s.oauth || String(s.value ?? "") !== "");
  function missing(record) {
    const all = secrets();
    return Object.keys(record.manifest.secrets).filter((n) => !(appsOf(all[n]).includes(record.name) && filled(all[n])));
  }

  const summary = (record) => ({
    name: record.name,
    description: record.manifest.description,
    functions: record.manifest.functions,
    secrets: Object.keys(record.manifest.secrets),
    hosts: record.manifest.hosts,
    hash: record.hash,
    requestedAt: record.requestedAt,
    ...(record.duringExposure ? { duringExposure: true } : {}),
  });
  // L'état d'une app : en service (active, ou en attente de ses secrets), et sa candidate éventuelle.
  function describe(name) {
    const current = recordOf(name);
    const candidate = candidateOf(name);
    if (!current && !candidate) return null;
    const out = current ? { ...summary(current), status: missing(current).length ? "secrets" : "active", missing: missing(current), review: current.review } : { ...summary(candidate), status: candidate.status, missing: [] };
    if (current && candidate) out.candidate = { hash: candidate.hash, status: candidate.status, requestedAt: candidate.requestedAt, review: candidate.review };
    if (!current) out.review = candidate.review;
    return out;
  }

  // La demande du dot : le cadre, puis la copie figée, candidate en attente de relecture.
  function request(name, { duringExposure = false } = {}) {
    if (!NAME.test(String(name ?? ""))) return { ok: false, reason: "name : le nom du dossier de l'app (state/apps/<nom>/), minuscules, chiffres et tirets" };
    const src = join(root, "state", "apps", name);
    if (!existsSync(src)) return { ok: false, reason: `pas d'app « ${name} » : écris-la dans /dot/apps/${name}/ (son code et app.yaml)` };
    const frame = checkApp(src, { name, maxChars: maxChars() });
    if (!frame.ok) return frame;
    if (recordOf(name)?.hash === frame.hash) return { ok: true, unchanged: true, ...describe(name) };
    const dir = join(store, `${name}.candidate`);
    const tmp = join(store, `.${name}.tmp`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    cpSync(src, join(tmp, "src"), { recursive: true });
    // La copie est vérifiée à son tour : le dot a pu changer un fichier pendant la copie.
    if (fingerprint(join(tmp, "src")) !== frame.hash) {
      rmSync(tmp, { recursive: true, force: true });
      return { ok: false, reason: "l'app a changé pendant la copie : redemande sa mise en service quand tu as fini de l'écrire" };
    }
    const record = { name, hash: frame.hash, chars: frame.chars, files: frame.files, manifest: frame.manifest, requestedAt: now().toISOString(), status: "relecture", ...(duringExposure ? { duringExposure: true } : {}) };
    writeFileSync(join(tmp, "app.json"), JSON.stringify(record, null, 2) + "\n");
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
    return { ok: true, ...describe(name), candidateHash: frame.hash };
  }

  // La candidate à relire : son dossier et son manifeste.
  function candidate(name) {
    const record = candidateOf(name);
    return record ? { ...record, dir: join(store, `${name}.candidate`, "src") } : null;
  }

  // L'avis du relecteur sur la candidate (celle-là, par son empreinte). Favorable : elle est mise en
  // service, à la place de la précédente. Défavorable : elle reste là, refusée, avec ses raisons.
  function decide(name, hash, review) {
    const record = candidateOf(name);
    if (!record || record.hash !== hash) return null; // remplacée entre-temps par une nouvelle demande
    const dir = join(store, `${name}.candidate`);
    const reviewed = { ...record, status: review.verdict === "favorable" ? "en service" : "refusée", review: { ...review, at: now().toISOString() } };
    writeFileSync(join(dir, "app.json"), JSON.stringify(reviewed, null, 2) + "\n");
    if (review.verdict !== "favorable") return describe(name);
    const previous = recordOf(name);
    rmSync(join(store, name), { recursive: true, force: true });
    renameSync(dir, join(store, name));
    return { ...describe(name), replaced: previous?.hash };
  }

  // La personne coupe une app, ou le dot retire sa demande : rien ne tourne plus sous ce nom.
  function remove(name) {
    if (!NAME.test(String(name ?? ""))) return false;
    const had = !!(recordOf(name) || candidateOf(name));
    rmSync(join(store, name), { recursive: true, force: true });
    rmSync(join(store, `${name}.candidate`), { recursive: true, force: true });
    return had;
  }

  function list() {
    try {
      return readdirSync(store)
        .map((n) => n.replace(/\.candidate$/, ""))
        .filter((n, i, all) => NAME.test(n) && all.indexOf(n) === i)
        .map((n) => describe(n))
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  // Pour dot-outils : les apps actives, telles qu'elles ont été vérifiées.
  const active = () => list().filter((a) => a.status === "active").map(({ candidate: _c, review: _r, ...a }) => ({ ...a, run: recordOf(a.name).manifest.run }));
  // Pour la vérification quotidienne des vulnérabilités : les apps en service, avec leur dossier.
  const inService = () => list().filter((a) => recordOf(a.name)).map((a) => ({ ...recordOf(a.name), dir: join(store, a.name, "src") }));

  // La porte des secrets : un secret du manifeste de cette app, rattaché à elle, et rien d'autre.
  function secretFor(app, name) {
    const record = recordOf(app);
    if (!record || !(name in record.manifest.secrets)) return null;
    const s = secrets()[name];
    if (!appsOf(s).includes(app) || !filled(s)) return null;
    if (missing(record).length) return null;
    return s;
  }

  // L'identité d'une app (et de sa construction) au proxy du coffre : dérivée du jeton de dot-outils.
  const identity = (kind, name) => createHmac("sha256", token()).update(`${kind}:${name}`).digest("hex");
  const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  function whoIs(proxyAuthorization) {
    const m = /^Basic\s+(\S+)/i.exec(String(proxyAuthorization ?? ""));
    if (!m) return null;
    const [user, pass = ""] = Buffer.from(m[1], "base64").toString("utf8").split(":");
    const k = /^(app|build)-([a-z][a-z0-9-]{0,39})$/.exec(user ?? "");
    if (!k || !token() || !same(identity(k[1], k[2]), pass)) return null;
    const record = recordOf(k[2]);
    if (!record) return null;
    return { kind: k[1], name: k[2], hosts: record.manifest.hosts, active: !missing(record).length };
  }
  const digest = (v) => createHmac("sha256", "outils").update(String(v)).digest("hex");
  const isOutils = (given) => typeof given === "string" && !!token() && same(digest(given), digest(token()));

  // Une alerte notée sur une app en service (vulnérabilités connues), pour ne la signaler qu'une fois.
  function note(name, field, value) {
    const record = recordOf(name);
    if (!record) return;
    writeFileSync(join(store, name, "app.json"), JSON.stringify({ ...record, [field]: value }, null, 2) + "\n");
  }

  return { request, candidate, decide, remove, list, get: describe, active, inService, note, secretFor, identity, whoIs, isOutils };
}

// Les serveurs dont une construction a besoin : les registres de paquets, en lecture.
export const BUILD_HOSTS = ["registry.npmjs.org:443", "pypi.org:443", "files.pythonhosted.org:443"];
