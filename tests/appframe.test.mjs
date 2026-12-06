// Le cadre d'une app : ce qui est vérifié avant toute relecture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const src = process.env.DOT_SRC ?? "/src";
const { checkApp, fingerprint } = await import(`${src}/vault/appframe.mjs`);

const MANIFEST = `name: demo
description: Une app de démonstration.
functions:
  saluer: Dit bonjour.
secrets:
  DEMO_KEY: La clé de démonstration
hosts: [ "api.example.com:443" ]
run: [ "node", "server.js" ]
`;
function app(files = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), "dot-app-")), "demo");
  mkdirSync(dir);
  for (const [path, content] of Object.entries({ "app.yaml": MANIFEST, "server.js": "console.log('ok');\n", ...files })) {
    if (content === null) continue;
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

test("une app dans le cadre : manifeste lu, taille comptée, empreinte stable", () => {
  const dir = app();
  const r = checkApp(dir, { name: "demo" });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.manifest.secrets, { DEMO_KEY: "La clé de démonstration" });
  assert.deepEqual(r.manifest.run, ["node", "server.js"]);
  assert.equal(r.hash, fingerprint(dir));
  writeFileSync(join(dir, "server.js"), "console.log('autre');\n");
  assert.notEqual(checkApp(dir, { name: "demo" }).hash, r.hash, "un changement change l'empreinte");
});

test("le manifeste : complet, et au nom du dossier", () => {
  assert.match(checkApp(app({ "app.yaml": null })).reason, /app.yaml illisible : absent/);
  assert.match(checkApp(app({ "app.yaml": MANIFEST.replace("  saluer: Dit bonjour.", "  saluer: Météo : le temps du jour") })).reason, /entre guillemets/, "le piège des deux-points");
  assert.match(checkApp(app({ "app.yaml": MANIFEST.replace("name: demo", "name: autre") }), { name: "demo" }).reason, /dossier s'appelle/);
  assert.match(checkApp(app({ "app.yaml": MANIFEST.replace(/run:.*\n/, "") })).reason, /^run/);
  assert.match(checkApp(app({ "app.yaml": MANIFEST.replace("DEMO_KEY", "demo_key") })).reason, /secrets : nom invalide/);
  assert.match(checkApp(app({ "app.yaml": MANIFEST.replace('"api.example.com:443"', '"*"') })).reason, /hosts/);
});

test("sans secret, pas d'app : le dot est renvoyé vers un skill, avec son propre accès internet", () => {
  for (const manifest of [MANIFEST.replace("secrets:\n  DEMO_KEY: La clé de démonstration\n", ""), MANIFEST.replace("secrets:\n  DEMO_KEY: La clé de démonstration\n", "secrets: {}\n")]) {
    const r = checkApp(app({ "app.yaml": manifest }));
    assert.equal(r.ok, false);
    assert.match(r.reason, /^secrets : aucun\..*en skill/);
  }
});

test("sources seulement : ni binaire, ni dépendances installées, ni lien", () => {
  assert.match(checkApp(app({ "outil.so": "x" })).reason, /binaire/);
  assert.match(checkApp(app({ "data.txt": "a\u0000b" })).reason, /binaire/);
  assert.match(checkApp(app({ "node_modules/x/index.js": "" })).reason, /dépendances installées/);
  const dir = app();
  symlinkSync("/etc/passwd", join(dir, "lien"));
  assert.match(checkApp(dir).reason, /lien symbolique/);
});

test("la taille : le code écrit compte, pas les fichiers de verrouillage", () => {
  const big = "x".repeat(60_000);
  assert.match(checkApp(app({ "server.js": big }), { maxChars: 50_000 }).reason, /au-delà de la limite \(50000/);
  assert.equal(checkApp(app({ "server.js": big }), { maxChars: 70_000 }).ok, true, "la limite est un réglage");
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { pad: big } });
  const pkg = JSON.stringify({ name: "demo", dependencies: { "left-pad": "1.3.0" } });
  assert.equal(checkApp(app({ "package.json": pkg, "package-lock.json": lock })).ok, true);
});

test("des dépendances figées à une version exacte", () => {
  const pkg = (deps, extra = {}) => JSON.stringify({ name: "demo", dependencies: deps, ...extra });
  assert.match(checkApp(app({ "package.json": pkg({ "left-pad": "1.3.0" }) })).reason, /package-lock.json est obligatoire/);
  assert.match(checkApp(app({ "package.json": pkg({ "left-pad": "^1.3.0" }), "package-lock.json": "{}" })).reason, /versions exactes/);
  assert.match(checkApp(app({ "package.json": pkg({ "left-pad": "1.3.0" }, { scripts: { postinstall: "curl x" } }), "package-lock.json": "{}" })).reason, /script d'installation/);
  assert.equal(checkApp(app({ "requirements.txt": "requests==2.32.3\ncertifi==2024.8.30  # commentaire\n" })).ok, true);
  assert.match(checkApp(app({ "requirements.txt": "requests>=2\n" })).reason, /version exacte/);
  assert.match(checkApp(app({ "requirements.txt": "--index-url http://ailleurs\n" })).reason, /option refusée/);
  assert.match(checkApp(app({ "pyproject.toml": "[project]\n" })).reason, /sans fichier de verrouillage/);
});
