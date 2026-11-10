// L'app mail : un serveur MCP (stdio) qui lit une boîte IMAP en lecture seule, pour le dot.
//
// Le serveur et les noms de ses secrets sont dans config.json (le dot les règle en installant l'app) ;
// les valeurs viennent de la porte de dot-outils, au moment de chaque lecture.

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import PostalMime from "postal-mime";
import { readMail } from "./imap.mjs";

const config = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
const [host, portText] = String(config.server ?? "").toLowerCase().split(":");
const port = Number(portText || 993);
const TEXT_MAX = 20_000;

async function secret(name) {
  const res = await fetch(`${process.env.DOT_SECRETS_URL}/${encodeURIComponent(name)}`, { headers: { authorization: `Bearer ${process.env.DOT_APP_TOKEN}` } });
  if (!res.ok) throw new Error(`le secret ${name} n'est pas disponible (${res.status})`);
  return res.text();
}
async function mail(args) {
  if (!host || port === 143) throw new Error("config.json : server doit être un serveur IMAP chiffré, ex. imap.example.com:993");
  return readMail({ host, port, user: await secret(config.user), password: await secret(config.password), ...args });
}

// Les noms de dossiers en IMAP sont en « UTF-7 modifié » (RFC 3501) : « &AOk-t&AOk- » pour « été ».
const fromImap = (name) => name.replace(/&([^-]*)-/g, (_, b) => (b === "" ? "&" : Buffer.from(b.replace(/,/g, "/"), "base64").swap16().toString("utf16le")));
const toImap = (name) =>
  String(name).replace(/&/g, "&-").replace(/[^\x20-\x7e]+/g, (run) => {
    const utf16 = Buffer.from(run, "utf16le").swap16();
    return `&${utf16.toString("base64").replace(/=+$/, "").replace(/\//g, ",")}-`;
  });

const person = (a) => (a ? (a.name ? `${a.name} <${a.address ?? ""}>` : (a.address ?? "")) : "");
const people = (list) => (list ?? []).map(person).filter(Boolean);
const cut = (t) => (t.length > TEXT_MAX ? `${t.slice(0, TEXT_MAX)}\n[… ${t.length - TEXT_MAX} caractères coupés]` : t);

const TOOLS = {
  dossiers: {
    description: "Les dossiers de la boîte mail.",
    inputSchema: { type: "object", properties: {} },
    run: async () => (await mail({ action: "folders" })).folders.map(fromImap),
  },
  chercher: {
    description: "Les mails d'un dossier qui répondent aux critères, les plus récents d'abord : uid, date, expéditeur, sujet, lu ou non. En-têtes seulement ; `lire` pour le contenu.",
    inputSchema: {
      type: "object",
      properties: {
        dossier: { type: "string", description: "INBOX par défaut" },
        depuis: { type: "string", description: "date (AAAA-MM-JJ)" },
        avant: { type: "string", description: "date (AAAA-MM-JJ)" },
        de: { type: "string", description: "expéditeur (une partie de l'adresse ou du nom)" },
        sujet: { type: "string" },
        texte: { type: "string", description: "dans le corps ou les en-têtes" },
        non_lus: { type: "boolean" },
        limite: { type: "number", description: "20 par défaut, 200 au plus" },
      },
    },
    run: async (a) => {
      const r = await mail({ action: "search", folder: toImap(a.dossier ?? "INBOX"), limit: a.limite ?? 20, query: { since: a.depuis, before: a.avant, from: a.de, subject: a.sujet, text: a.texte, unseen: a.non_lus } });
      const messages = [];
      for (const m of r.messages) {
        const h = await PostalMime.parse(`${m.headers}\r\n\r\n`);
        messages.push({ uid: m.uid, date: h.date ?? m.date, de: person(h.from), sujet: h.subject ?? "", lu: m.flags.includes("\\Seen"), taille: m.size });
      }
      return { dossier: fromImap(r.folder), total: r.total, messages };
    },
  },
  lire: {
    description: "Des mails entiers (20 au plus), décodés : expéditeur, destinataires, sujet, date, texte, pièces jointes (nom, type, taille). Ne les marque pas comme lus.",
    inputSchema: {
      type: "object",
      properties: { uids: { type: "array", items: { type: "number" }, description: "les uid renvoyés par chercher" }, dossier: { type: "string", description: "INBOX par défaut" } },
      required: ["uids"],
    },
    run: async (a) => {
      const r = await mail({ action: "fetch", folder: toImap(a.dossier ?? "INBOX"), uids: a.uids ?? [] });
      const messages = [];
      for (const m of r.messages) {
        const e = await PostalMime.parse(m.raw);
        messages.push({
          uid: m.uid,
          date: e.date ?? m.date,
          de: person(e.from),
          a: people(e.to),
          cc: people(e.cc),
          sujet: e.subject ?? "",
          texte: cut((e.text ?? (e.html ?? "").replace(/<[^>]+>/g, " ")).trim()),
          pieces_jointes: (e.attachments ?? []).map((p) => ({ nom: p.filename ?? "", type: p.mimeType, taille: p.content?.byteLength ?? 0 })),
        });
      }
      return { dossier: fromImap(r.folder), messages };
    },
  },
};

// --- MCP, en stdio : une requête JSON-RPC par ligne ---------------------------------------------

const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
async function onMessage(m) {
  if (m.id === undefined) return; // notifications
  if (m.method === "initialize") {
    return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "dot-app-mail", version: "1.0.0" } } });
  }
  if (m.method === "ping") return out({ jsonrpc: "2.0", id: m.id, result: {} });
  if (m.method === "tools/list") {
    return out({ jsonrpc: "2.0", id: m.id, result: { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) } });
  }
  if (m.method === "tools/call") {
    const tool = TOOLS[m.params?.name];
    if (!tool) return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: `outil inconnu : ${m.params?.name}` } });
    try {
      const result = await tool.run(m.params?.arguments ?? {});
      return out({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify(result, null, 1) }] } });
    } catch (error) {
      return out({ jsonrpc: "2.0", id: m.id, result: { isError: true, content: [{ type: "text", text: String(error?.message ?? error) }] } });
    }
  }
  out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `méthode inconnue : ${m.method}` } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  onMessage(m).catch((error) => process.stderr.write(`${error?.stack ?? error}\n`));
});
