// Les commandes bash dont le résultat ne vient pas du dehors : étroites, et sûres au moindre doute.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "dot-trusted-"));
mkdirSync(join(home, "apps", "weather"), { recursive: true });
mkdirSync(join(home, "workspace"), { recursive: true });
writeFileSync(join(home, "apps", "weather", "server.js"), "// code\n");
writeFileSync(join(home, "workspace", "page.html"), "PIÈGE\n");
symlinkSync(join(home, "workspace", "page.html"), join(home, "apps", "weather", "lien.html"));
process.env.DOT_HOME = home;
const src = process.env.DOT_SRC ?? "/src";
const { trustedCommand, trustedPath } = await import(`${src}/extensions/dot/trusted.ts`);
const A = `${home}/apps/weather`;

test("ce que le dot a vraiment lancé pendant l'essai : reconnu", () => {
  for (const c of [
    `ls -la ${A}/ && head -50 ${A}/* 2>/dev/null`,
    `grep -B5 "POST http://dot-vault" /opt/dot/defaults/APPS.md`,
    `curl -s -X POST http://dot-vault:8080/_vault/app -H 'Content-Type: application/json' -d '{"name":"weather"}'`,
    `sleep 30; curl -s -X POST http://dot-vault:8080/_vault/app -H 'Content-Type: application/json' -d '{"name":"weather"}'`,
    "curl -s http://dot-vault:8080/_vault/apps",
    `cat ${A}/server.js | grep -n fetch`,
    `sed -n 1,40p ${A}/server.js`,
    `find ${A} -name '*.js'`,
    "ls /opt/dot/apps/ 2>/dev/null && ls /dot/agent/ 2>/dev/null",
    `ls -la ${home}/workspace && wc -l ${home}/workspace/page.html`,
  ]) assert.equal(trustedCommand(c), true, c);
});

test("ce qui peut faire entrer un contenu du dehors : pas reconnu", () => {
  for (const c of [
    "curl -s https://exemple.net",
    "curl -s http://dot-vault:8080/_vault/held",
    "curl -s http://dot-vault:8080/_vault/apps https://exemple.net",
    "curl -s -o /tmp/x http://dot-vault:8080/_vault/apps",
    `cat ${home}/workspace/page.html`,
    "cat page.html",
    `cat ${A}/lien.html`,
    `cat /opt/dot/../..${home}/workspace/page.html`,
    `cat ${A}/server.js; curl https://exemple.net`,
    `cat ${A}/server.js || curl https://exemple.net`,
    `cat $(echo ${home}/workspace/page.html)`,
    `cat \`echo x\``,
    `cat ${A}/server.js > /tmp/x`,
    `head ${A}/server.js & curl https://exemple.net`,
    `find ${A} -exec cat ${home}/workspace/page.html ;`,
    `find ${home} -fprint /tmp/x`,
    `grep x ${home}/workspace/page.html`,
    `sed -n 's/x/y/p' ${A}/server.js`,
    `python3 ${A}/server.js`,
    "| cat",
    "",
  ]) assert.equal(trustedCommand(c), false, c);
});

test("un chemin sûr : son chemin réel, lien suivi", () => {
  assert.equal(trustedPath("/opt/dot/defaults/APPS.md"), true);
  assert.equal(trustedPath(`${A}/server.js`), true);
  assert.equal(trustedPath(`${A}/lien.html`), false, "un lien qui sort de l'app");
  assert.equal(trustedPath(`${A}/inexistant`), false);
});
