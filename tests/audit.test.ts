// Le registre des outils : chaque appel d'outil est déclaré au coffre (départ, fin), sans attendre sa réponse.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const posts: any[] = [];
let down = false;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (down) {
      res.writeHead(503);
      return res.end("coupé");
    }
    posts.push({ path: req.url, body: JSON.parse(body) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
after(() => server.close());
const home = mkdtempSync(join(tmpdir(), "dot-registre-"));
Object.assign(process.env, { DOT_HOME: home, DOT_ROLE: "worker", DOT_SESSION: "dot-evenement-abc", DOT_VAULT: `http://127.0.0.1:${(server.address() as any).port}` });

const handlers: Record<string, (...a: any[]) => any> = {};
const pi: any = { on: (name: string, fn: any) => (handlers[name] = fn) };
const src = process.env.DOT_SRC ?? "/src";
const { audit, summarize } = await import(`${src}/extensions/dot/audit.ts`);
audit(pi);
const settle = () => new Promise((r) => setTimeout(r, 150));

test("un appel d'outil : déclaré au départ et à la fin, numéroté, rattaché au run", async () => {
  assert.equal(handlers.tool_call({ toolCallId: "t1", toolName: "bash", input: { command: "ls /dot" } }), undefined, "rien n'est bloqué ni attendu");
  handlers.tool_result({ toolCallId: "t1", toolName: "bash", input: {}, content: [{ type: "text", text: "abc" }], isError: false });
  await settle();
  assert.equal(posts.length, 2);
  const [call, result] = posts.map((p) => p.body);
  assert.equal(posts[0].path, "/_vault/tool");
  assert.deepEqual([call.phase, call.tool, call.input, call.role, call.piSession, call.seq], ["call", "bash", '{"command":"ls /dot"}', "run", "dot-evenement-abc", 1]);
  assert.deepEqual([result.phase, result.error, result.chars, result.seq], ["result", false, 3, 2]);
  assert.equal(typeof result.ms, "number");
});

test("le contenu d'un fichier écrit n'est pas recopié, sa taille l'est ; un argument long est coupé", () => {
  assert.equal(summarize("write", { path: "/dot/a.txt", content: "x".repeat(50) }), '{"path":"/dot/a.txt","chars":50}');
  assert.equal(summarize("edit", { path: "/dot/a.txt", edits: [{}, {}] }), '{"path":"/dot/a.txt","edits":2}');
  assert.match(summarize("bash", { command: "y".repeat(5000) }), /…\[\+\d+\]$/);
});

test("le coffre injoignable : l'outil marche quand même, et c'est noté une fois au journal du dot", async () => {
  down = true;
  handlers.tool_call({ toolCallId: "t2", toolName: "read", input: { path: "/x" } });
  handlers.tool_call({ toolCallId: "t3", toolName: "read", input: { path: "/y" } });
  await settle();
  down = false;
  handlers.tool_call({ toolCallId: "t4", toolName: "read", input: { path: "/z" } });
  await settle();
  const day = new Date().toLocaleDateString("sv-SE");
  const journal = readFileSync(join(home, "logs", `${day}.jsonl`), "utf8");
  assert.equal((journal.match(/audit\.lost/g) ?? []).length, 1);
  assert.match(journal, /audit\.back/);
  assert.equal(posts.at(-1).body.seq, 5, "les numéros continuent : le trou (3 et 4) se voit au registre");
});
