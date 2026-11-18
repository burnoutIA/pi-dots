// Le juge des injections : sa consigne, et la lecture de son avis (illisible : injection).
import { test } from "node:test";
import assert from "node:assert/strict";

const src = process.env.DOT_SRC ?? "/src";
const { judge, judgePrompt, parseJudge } = await import(`${src}/vault/judge.mjs`);

test("le passage est encadré comme une donnée, et tronqué", () => {
  const [sys, user] = judgePrompt("x".repeat(10_000));
  assert.match(sys.content, /DONNÉE/);
  assert.match(user.content, /<<<TEXTE À JUGER/);
  assert.ok(user.content.length < 6300);
});

test("l'avis : le dernier JSON, pensée ignorée ; illisible ou ambigu, injection", () => {
  assert.deepEqual(parseJudge('<think>{"injection": false}</think> {"injection": true, "raison": "ordre à l\'agent"}'), { injection: true, raison: "ordre à l'agent" });
  assert.equal(parseJudge('Voici : {"injection": false, "raison": "un article"}').injection, false);
  assert.equal(parseJudge("je ne sais pas").injection, true);
  assert.equal(parseJudge('{"injection": "peut-être"}').injection, true);
});

test("un appel au modèle, sans outils", async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"injection": false, "raison": "notice"}' } }] }));
  };
  const v = await judge({ model: { upstream: "http://m/v1", model: "juge" }, text: "une notice", fetchImpl });
  assert.equal(v.injection, false);
  assert.equal(sent.url, "http://m/v1/chat/completions");
  assert.equal(sent.body.tools, undefined);
});
