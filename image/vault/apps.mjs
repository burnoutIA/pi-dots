// Les apps du dot, vues du coffre (voir docs/secrets-apps.md).
//
// Le dot écrit une app dans son dossier (state/apps/<nom>/) et demande sa mise en service. Le coffre
// vérifie le cadre, puis en garde une copie figée, avec son empreinte, à la racine du dossier du dot
// (.apps/<nom>/), hors de sa portée : c'est cette copie, et elle seule, que dot-outils fait tourner.
// Une modification par le dot n'a d'effet qu'à une nouvelle demande, qui repasse par le cadre.
//
// Une app est active quand chacun de ses secrets est rempli dans le fichier du dot et rattaché à
// elle (`app: <nom>`) : c'est le geste de la personne qui vaut accord.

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

  // Un secret d'une app : rattaché à elle, et rempli.
  const filled = (s) => !!s && (!!s.oauth || String(s.value ?? "") !== "");
  function missing(record) {
    const all = secrets();
    return Object.keys(record.manifest.secrets).filter((n) => !(appsOf(all[n]).includes(record.name) && filled(all[n])));
  }

  function describe(record) {
    if (!record) return null;
    const lacking = missing(record);
    return {
      name: record.name,
      description: record.manifest.description,
      functions: record.manifest.functions,
      secrets: Object.keys(record.manifest.secrets),
      hosts: record.manifest.hosts,
      hash: record.hash,
      requestedAt: record.requestedAt,
      status: lacking.length ? "secrets" : "active",
      missing: lacking,
    };
  }

  // La demande du dot : le cadre, puis la copie figée. Une app refusée garde sa version précédente.
  function request(name) {
    if (!NAME.test(String(name ?? ""))) return { ok: false, reason: "name : le nom du dossier de l'app (state/apps/<nom>/), minuscules, chiffres et tirets" };
    const src = join(root, "state", "apps", name);
    if (!existsSync(src)) return { ok: false, reason: `pas d'app « ${name} » : écris-la dans /dot/apps/${name}/ (son code et app.yaml)` };
    const frame = checkApp(src, { name, maxChars: maxChars() });
    if (!frame.ok) return frame;
    const dir = join(store, name);
    const tmp = join(store, `.${name}.tmp`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    cpSync(src, join(tmp, "src"), { recursive: true });
    // La copie est vérifiée à son tour : le dot a pu changer un fichier pendant la copie.
    if (fingerprint(join(tmp, "src")) !== frame.hash) {
      rmSync(tmp, { recursive: true, force: true });
      return { ok: false, reason: "l'app a changé pendant la copie : redemande sa mise en service quand tu as fini de l'écrire" };
    }
    const record = { name, hash: frame.hash, chars: frame.chars, files: frame.files, manifest: frame.manifest, requestedAt: now().toISOString() };
    writeFileSync(join(tmp, "app.json"), JSON.stringify(record, null, 2) + "\n");
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
    return { ok: true, ...describe(record) };
  }

  function list() {
    try {
      return readdirSync(store)
        .filter((n) => NAME.test(n))
        .map((n) => describe(recordOf(n)))
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  // Pour dot-outils : les apps actives, telles qu'elles ont été vérifiées.
  const active = () => list().filter((a) => a.status === "active").map((a) => ({ ...a, run: recordOf(a.name).manifest.run }));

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

  return { request, list, get: (n) => describe(recordOf(n)), active, secretFor, identity, whoIs, isOutils };
}

// Les serveurs dont une construction a besoin : les registres de paquets, en lecture.
export const BUILD_HOSTS = ["registry.npmjs.org:443", "pypi.org:443", "files.pythonhosted.org:443"];
