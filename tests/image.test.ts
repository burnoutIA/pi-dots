// generate_image : seulement avec DOT_IMAGE_MODEL ; par la passerelle du coffre, au format d'OpenAI.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "dot-image-"));
const seen: any[] = [];
const vault = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
    res.setHeader("content-type", "application/json");
    if (JSON.parse(body).prompt.includes("refus")) return res.writeHead(404).end(JSON.stringify({ error: { message: "Modèle d'images inconnu" } }));
    res.end(JSON.stringify({ created: 1, data: [{ b64_json: Buffer.from("PNG").toString("base64") }], model: "flux", size: "832x1216", seed: 42 }));
  });
});
await new Promise<void>((r) => vault.listen(0, "127.0.0.1", () => r()));
after(() => vault.close());
Object.assign(process.env, { DOT_HOME: home, DOT_IMAGE_MODEL: "flux", DOT_PROVIDER: "local", DOT_VAULT: `http://127.0.0.1:${(vault.address() as any).port}` });

const { registerHooks } = await import("node:module");
const PI = "file:///usr/local/lib/node_modules/@earendil-works/pi-coding-agent/package.json";
registerHooks({ resolve(spec: string, context: any, next: any) { try { return next(spec, context); } catch (error) { if (/^[./]|^node:|^file:/.test(spec)) throw error; return next(spec, { ...context, parentURL: PI }); } } });
const src = process.env.DOT_SRC ?? "/src";
const { images } = await import(`${src}/extensions/dot/image.ts`);
const sent: string[] = [];
(globalThis as any).__dot.sendFile = async (f: string) => void sent.push(f);
const tools: Record<string, any> = {};
images({ on() {}, registerTool: (t: any) => (tools[t.name] = t) } as any);

test("l'image : demandée au format d'OpenAI par la passerelle, rangée et envoyée", async () => {
  const r = await tools.generate_image.execute("1", { prompt: "a cat in space", width: 832, height: 1216, seed: 42 });
  assert.equal(r.isError, false);
  assert.equal(seen[0].url, "/model/local/images/generations");
  assert.equal(seen[0].auth, "Bearer dot-vault", "le leurre que la passerelle remplace par la clé");
  assert.deepEqual(seen[0].body, { model: "flux", prompt: "a cat in space", size: "832x1216", n: 1, response_format: "b64_json", seed: 42 });
  const file = sent[0];
  assert.ok(file.startsWith(join(home, "workspace", "images")));
  assert.equal(readFileSync(file, "utf8"), "PNG");
  assert.match(r.content[0].text, /seed 42.*sent to the person/);
});

test("un refus du serveur est dit au dot, sans fichier", async () => {
  const before = sent.length;
  const r = await tools.generate_image.execute("2", { prompt: "refus" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Modèle d'images inconnu.*images\/generations/);
  assert.equal(sent.length, before);
});

test("sans DOT_IMAGE_MODEL, pas d'outil", async () => {
  const out = (await import("node:child_process")).execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(s, c, n) { try { return n(s, c); } catch (e) { if (/^[./]|^node:|^file:/.test(s)) throw e; return n(s, { ...c, parentURL: "${PI}" }); } } });
    const { images } = await import("${src}/extensions/dot/image.ts");
    const names = []; images({ on() {}, registerTool: (t) => names.push(t.name) }); console.log(names.length);`], { env: { ...process.env, DOT_IMAGE_MODEL: "" }, encoding: "utf8" });
  assert.equal(out.trim(), "0");
  assert.equal(existsSync(join(home, "workspace", "images")), true);
});
