// Le cadre d'une app (voir docs/secrets-apps.md) : ce qui est vérifié avant toute relecture, sans modèle.
//
// Une app est un dossier écrit par le dot (state/apps/<nom>/) : son code, en sources, et son manifeste
// app.yaml. Le cadre dit si elle peut être examinée : un manifeste complet, des sources seulement
// (pas de binaire, pas de dépendances installées), une taille que le relecteur lit d'une traite, et des
// dépendances figées à une version exacte. L'empreinte fige ce qui a été vérifié.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const YAML = createRequire(process.env.DOT_NODE_MODULES ?? "/usr/local/lib/node_modules/")("yaml");

export const DEFAULT_MAX_CHARS = 50_000;
const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const SECRET = /^[A-Z][A-Z0-9_]*$/;
const FUNCTION = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const HOST = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$|^[a-z0-9-]+(\.[a-z0-9-]+)*:\d+$/;
// Écrits par un outil, pas par le dot : pas comptés dans la taille (le relecteur les lit pour les versions).
const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "uv.lock", "poetry.lock", "Cargo.lock", "go.sum"]);
// Ce qui ne s'écrit pas à la main : des dépendances installées, des produits de construction.
const BUILT_DIRS = new Set(["node_modules", ".venv", "venv", "__pycache__", "target", "dist", "build", ".git"]);
const BINARY_EXT = /\.(so|dylib|dll|exe|bin|wasm|jar|class|pyc|pyo|o|a|node|zip|tar|gz|tgz|whl|egg)$/i;
const FILE_MAX = 1_000_000;

const fail = (reason) => ({ ok: false, reason });

// Le manifeste : name, description, functions, secrets, hosts, run.
export function readManifest(dir, expectedName) {
  let m;
  try {
    m = YAML.parse(readFileSync(join(dir, "app.yaml"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fail("app.yaml illisible : absent");
    // Le piège le plus courant : un texte qui contient « : » sans guillemets.
    const hint = /mapping|Nested|Implicit keys/i.test(error.message) ? " (un texte qui contient « : » doit être entre guillemets, ex. lire: \"Les mails : en-têtes seulement\")" : "";
    return fail(`app.yaml illisible : ${error.message.split("\n")[0]}${hint}`);
  }
  if (!m || typeof m !== "object") return fail("app.yaml : un objet attendu (name, description, functions, secrets, hosts, run)");
  if (!NAME.test(String(m.name ?? ""))) return fail("name : minuscules, chiffres et tirets (40 caractères au plus)");
  if (expectedName && m.name !== expectedName) return fail(`name : « ${m.name} », alors que le dossier s'appelle « ${expectedName} »`);
  if (!String(m.description ?? "").trim()) return fail("description : ce que fait l'app, en une phrase pour la personne");
  const functions = m.functions && typeof m.functions === "object" && !Array.isArray(m.functions) ? m.functions : null;
  if (!functions || !Object.keys(functions).length) return fail("functions : chaque fonction de l'app et ce qu'elle fait");
  for (const [f, d] of Object.entries(functions)) {
    if (!FUNCTION.test(f)) return fail(`functions : nom invalide « ${f} »`);
    if (!String(d ?? "").trim()) return fail(`functions.${f} : ce qu'elle fait, en clair`);
  }
  const secrets = m.secrets ?? {};
  if (typeof secrets !== "object" || Array.isArray(secrets)) return fail("secrets : NOM: à quoi il sert");
  for (const [s, d] of Object.entries(secrets)) {
    if (!SECRET.test(s)) return fail(`secrets : nom invalide « ${s} » (MAJUSCULES_ET_CHIFFRES)`);
    if (!String(d ?? "").trim()) return fail(`secrets.${s} : ce qu'il faut y mettre, pour la personne`);
  }
  // Une app sert à utiliser un secret sans le voir. Sans secret, elle n'apporte aucune protection et
  // bride le dot (seulement les serveurs de son manifeste) : l'outil s'installe chez lui.
  if (!Object.keys(secrets).length)
    return fail("secrets : aucun. Une app ne sert qu'à utiliser un secret sans le voir : sans secret, installe l'outil chez toi, en skill (son SKILL.md et ses scripts, ses dépendances dans /dot/workspace). Il aura ton accès internet, sans liste de serveurs ni relecture");
  const hosts = m.hosts ?? [];
  if (!Array.isArray(hosts)) return fail("hosts : la liste des serveurs que l'app a le droit de joindre");
  for (const h of hosts) if (!HOST.test(String(h).toLowerCase())) return fail(`hosts : « ${h} » (ex. api.example.com, *.example.com, imap.example.com:993)`);
  const run = m.run;
  if (!Array.isArray(run) || !run.length || run.some((x) => typeof x !== "string" || !x)) return fail('run : la commande qui lance le serveur MCP (stdio), ex. ["node", "server.js"]');
  return {
    ok: true,
    manifest: {
      name: m.name,
      description: String(m.description).trim(),
      functions: Object.fromEntries(Object.entries(functions).map(([k, v]) => [k, String(v).trim()])),
      secrets: Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, String(v).trim()])),
      hosts: hosts.map((h) => String(h).toLowerCase()),
      run,
    },
  };
}

// Les fichiers de l'app (chemins relatifs, triés). Un lien symbolique est refusé : il pourrait
// faire entrer dans l'app un fichier hors de son dossier.
function walk(dir, rel = "", out = []) {
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const path = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(dir, path));
    if (st.isSymbolicLink()) throw Object.assign(new Error(`${path} : un lien symbolique (le code doit être dans le dossier)`), { frame: true });
    if (st.isDirectory()) {
      if (BUILT_DIRS.has(name)) throw Object.assign(new Error(`${path}/ : des dépendances installées ou un produit de construction ; l'app est construite à partir de ses sources`), { frame: true });
      walk(dir, path, out);
    } else if (st.isFile()) out.push({ path, size: st.size });
  }
  return out;
}

// Les dépendances, figées à une version exacte.
function pinned(dir, files) {
  const has = (f) => files.some((x) => x.path === f);
  if (has("package.json")) {
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    } catch {
      return "package.json illisible";
    }
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
    if (Object.keys(deps).length && !has("package-lock.json")) return "package.json a des dépendances : package-lock.json est obligatoire (versions exactes)";
    const loose = Object.entries(deps).filter(([, v]) => !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(String(v)));
    if (loose.length) return `package.json : versions exactes attendues (${loose.map(([k, v]) => `${k}@${v}`).join(", ")})`;
    if (pkg.scripts && Object.keys(pkg.scripts).some((s) => /^(pre|post)?install$|^prepare$/.test(s))) return "package.json : pas de script d'installation (preinstall, install, postinstall, prepare)";
  }
  if (has("requirements.txt")) {
    for (const raw of readFileSync(join(dir, "requirements.txt"), "utf8").split("\n")) {
      const line = raw.replace(/#.*/, "").trim();
      if (!line || line.startsWith("--hash")) continue;
      if (line.startsWith("-")) return `requirements.txt : option refusée « ${line} »`;
      if (!/^[A-Za-z0-9._-]+(\[[A-Za-z0-9,._-]+\])?==[A-Za-z0-9.!+_-]+(\s*\\)?(\s+--hash=\S+)*$/.test(line)) return `requirements.txt : version exacte attendue (paquet==1.2.3), pas « ${line} »`;
    }
  }
  if (has("pyproject.toml") && !has("requirements.txt") && !has("uv.lock") && !has("poetry.lock")) return "pyproject.toml sans fichier de verrouillage (requirements.txt à versions exactes, uv.lock ou poetry.lock)";
  if (has("Cargo.toml") && !has("Cargo.lock")) return "Cargo.toml : Cargo.lock est obligatoire";
  if (has("go.mod") && !has("go.sum")) return "go.mod : go.sum est obligatoire";
  return null;
}

// Le cadre : { ok, manifest, chars, files, hash } ou { ok: false, reason }.
export function checkApp(dir, { name, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const read = readManifest(dir, name);
  if (!read.ok) return read;
  let files;
  try {
    files = walk(dir);
  } catch (error) {
    if (error.frame) return fail(error.message);
    return fail(`dossier illisible : ${error.message}`);
  }
  let chars = 0;
  const digest = createHash("sha256");
  for (const f of files) {
    if (BINARY_EXT.test(f.path)) return fail(`${f.path} : un binaire ; le code écrit par le dot est en sources seulement`);
    if (f.size > FILE_MAX) return fail(`${f.path} : plus de ${FILE_MAX / 1_000_000} Mo`);
    const buf = readFileSync(join(dir, f.path));
    if (buf.subarray(0, 8192).includes(0)) return fail(`${f.path} : un binaire ; le code écrit par le dot est en sources seulement`);
    const base = f.path.split("/").at(-1);
    if (!LOCKFILES.has(base)) chars += buf.toString("utf8").length;
    digest.update(`${f.path}\0${createHash("sha256").update(buf).digest("hex")}\n`);
  }
  if (chars > maxChars) return fail(`${chars} caractères de code, au-delà de la limite (${maxChars}, DOT_APP_MAX_CHARS) : découpe l'app (une app par service) ou allège-la`);
  const loose = pinned(dir, files);
  if (loose) return fail(loose);
  return { ok: true, manifest: read.manifest, chars, files: files.map((f) => f.path), hash: digest.digest("hex") };
}

// L'empreinte seule (pour vérifier qu'une copie est bien celle qui a été vérifiée).
export function fingerprint(dir) {
  const digest = createHash("sha256");
  for (const f of walk(dir)) digest.update(`${f.path}\0${createHash("sha256").update(readFileSync(join(dir, f.path))).digest("hex")}\n`);
  return digest.digest("hex");
}
