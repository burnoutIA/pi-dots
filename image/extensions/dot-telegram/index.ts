// dot-telegram — extension pi : la personne parle au dot par un bot Telegram.
//
//   - ses messages (texte, photos, fichiers) sont transmis à l'agent ; la réponse finale lui
//     revient ;
//   - quand l'agent travaille de lui-même, rien ne part, sauf ce qu'il envoie avec `notify`
//     (l'extension `dot` passe par la fonction `send` posée ici) ;
//   - l'agent envoie un fichier de son dossier de travail avec `send_file` ;
//   - commandes : /new (nouvelle conversation), /status, /pause, /resume.
//
// Configuration : TELEGRAM_OWNER_ID (l'identifiant de la personne, seule écoutée). Le jeton du bot
// n'est pas dans l'environnement du dot : les appels passent par la passerelle Telegram du coffre
// (DOT_VAULT/telegram/<méthode>), qui ajoute le jeton. Hors coffre, TELEGRAM_BOT_TOKEN marche aussi.
// Sans identifiant, l'extension ne fait rien.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { Type } from "typebox";
import { log } from "../dot/log.ts";
import { markdownToHtml, splitMessage } from "./markdown.ts";

interface Attachment {
  id: string;
  name: string;
  mime: string;
  bytes: number;
}

const TOKEN = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
const VAULT = process.env.DOT_VAULT?.trim().replace(/\/$/, "") ?? "";
const OWNER = Number(process.env.TELEGRAM_OWNER_ID);
const API = TOKEN ? `https://api.telegram.org/bot${TOKEN}` : VAULT ? `${VAULT}/telegram` : "";
const FILE_API = TOKEN ? `https://api.telegram.org/file/bot${TOKEN}` : VAULT ? `${VAULT}/telegram/file` : "";
const HOME = process.env.DOT_HOME ?? "/dot";
const FILES = join(HOME, "workspace", "files");
const LOCK = join(process.env.PI_CODING_AGENT_DIR ?? HOME, "telegram.lock");
const NEW_COMMAND = "telegram-new";
const TYPING_EVERY_MS = 4000;
const LATE_SECONDS = 120; // message livré par Telegram avec plus de retard : noté
const STALE_COMMAND_SECONDS = 600; // un /eteindre plus vieux n'éteint pas (comme /allumer chez le veilleur)
const TYPING_MAX_MS = 20 * 60_000;
const MAX_SEND_BYTES = 50 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

function attachmentOf(msg: any): Attachment | null {
  if (Array.isArray(msg?.photo) && msg.photo.length) {
    const photo = msg.photo[msg.photo.length - 1];
    return { id: photo.file_id, name: "photo.jpg", mime: "image/jpeg", bytes: photo.file_size ?? 0 };
  }
  for (const kind of ["document", "video", "audio", "voice", "animation", "video_note"]) {
    const file = msg?.[kind];
    if (file?.file_id) return { id: file.file_id, name: file.file_name ?? kind, mime: file.mime_type ?? "", bytes: file.file_size ?? 0 };
  }
  return null;
}

function fileName(dir: string, wanted: string, remotePath: string): string {
  const ext = (extname(wanted) || extname(remotePath)).replace(/[^.\w]/g, "").slice(0, 12);
  const stem = basename(wanted, extname(wanted)).normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\w.-]+/g, "-").replace(/^[-.]+|-+$/g, "").slice(0, 60) || "fichier";
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  for (let n = 1; ; n += 1) {
    const name = `${stamp}-${stem}${n > 1 ? `-${n}` : ""}${ext}`;
    if (!existsSync(join(dir, name))) return name;
  }
}

const megabytes = (bytes: number) => (bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1000))} Ko` : `${(bytes / 1e6).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} Mo`);

// Un bot n'a qu'un lecteur : un second pi sur le même dossier n'écoute pas.
function takeLock(): boolean {
  try {
    const pid = Number(readFileSync(LOCK, "utf8"));
    // Le verrou ne compte que s'il désigne un pi vivant : après un redémarrage, son numéro peut
    // être repris par un tout autre processus.
    if (pid && pid !== process.pid) {
      try {
        if (/(^|\/)pi(\0|$)/.test(readFileSync(`/proc/${pid}/cmdline`, "utf8"))) return false;
      } catch {}
    }
  } catch {}
  writeFileSync(LOCK, String(process.pid));
  return true;
}
function releaseLock() {
  try {
    if (Number(readFileSync(LOCK, "utf8")) === process.pid) rmSync(LOCK, { force: true });
  } catch {}
}

// Survit au remplacement de session (/new recharge l'extension, pas le processus).
const shared = ((globalThis as any).__dotTelegram ??= { offset: 0, chat: 0 }) as { offset: number; chat: number };
const dot = ((globalThis as any).__dot ??= {}) as {
  senders?: Record<string, (text: string) => void>;
  channelCommands?: () => { name: string; description: string; run?: (args: string) => Promise<{ text: string; files?: string[] }>; pi?: string }[];
  reply?: (text: string) => void;
  sendFile?: (file: string, caption?: string) => Promise<void>;
};

function assistantText(m: any): string {
  if (m?.role !== "assistant") return "";
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return "";
  return m.content.filter((c: any) => c.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("\n");
}

export default function (pi: ExtensionAPI) {
  if (!API || !Number.isInteger(OWNER) || !process.env.TELEGRAM_OWNER_ID) return;
  const api = API;

  // Chaque appel a une limite de temps : une connexion coupée sans prévenir (le coffre relancé,
  // le réseau qui tombe) ne doit pas bloquer la lecture des messages pour toujours.
  async function tg(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const limit = AbortSignal.timeout(method === "getUpdates" ? 70_000 : 30_000);
    const res = await fetch(`${api}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    const json: any = await res.json();
    if (!json.ok) throw new Error(`Telegram ${method}: ${json.description}`);
    return json.result;
  }

  const chatId = () => shared.chat || OWNER;

  // Le markdown de l'agent part converti en HTML de Telegram. Si Telegram le refuse (une balise
  // qu'il n'accepte pas, un message devenu trop long), le même morceau repart en texte brut :
  // moins joli, mais jamais perdu.
  let sendQueue: Promise<unknown> = Promise.resolve();
  function sendText(chat: number, text: string) {
    for (const part of splitMessage(text)) {
      sendQueue = sendQueue.then(async () => {
        const plain = { chat_id: chat, text: part, disable_web_page_preview: true };
        try {
          await tg("sendMessage", { ...plain, text: markdownToHtml(part), parse_mode: "HTML" });
        } catch (error: any) {
          log("telegram.html_refused", { error: String(error?.message).slice(0, 200) });
          await tg("sendMessage", plain).catch(() => {});
        }
      });
    }
  }
  (dot.senders ??= {}).telegram = (text: string) => sendText(chatId(), text);

  // Dans un run de travail, on peut écrire à la personne (`notify`, `send_file`), mais seul le
  // pi de la conversation écoute le bot et lui renvoie ses réponses.
  const WORKER = process.env.DOT_ROLE === "worker";

  function deliver(file: string, caption = ""): Promise<void> {
    const photo = /\.(png|jpe?g|webp)$/i.test(file);
    const sent = sendQueue.then(async () => {
      const form = new FormData();
      form.set("chat_id", String(chatId()));
      if (caption) form.set("caption", caption.slice(0, 1000));
      form.set(photo ? "photo" : "document", new Blob([readFileSync(file)]), basename(file));
      const res = await fetch(`${api}/${photo ? "sendPhoto" : "sendDocument"}`, { method: "POST", body: form, signal: AbortSignal.timeout(120_000) });
      const json: any = await res.json();
      if (!json.ok) throw new Error(json.description);
    });
    sendQueue = sent.catch(() => {});
    return sent;
  }

  dot.sendFile = (file: string, caption = "") => deliver(file, caption);

  pi.on("before_agent_start", (event: any) => {
    event.systemPromptOptions.sections = {
      ...(event.systemPromptOptions.sections ?? {}),
      telegram: WORKER
        ? "The person is reachable on Telegram, but nothing of this run reaches them unless you call `notify` (a message) or `send_file` (a file of your working directory)."
        : "The person talks to you through Telegram, from their phone. When they write to you, they receive only the text of your final reply: they do not see this terminal, your tool calls, or any file. " +
          "Reading an image with `read` shows it to you, never to them: to show or give them a file, call `send_file`.",
    };
  });

  pi.registerTool({
    name: "send_file",
    label: "send_file",
    description: "Send a file from your working directory to the person on Telegram. Images (png, jpg, webp) are displayed in the chat; other files arrive as documents.",
    promptSnippet: "send_file: show an image or send a file to the person on Telegram",
    parameters: Type.Object({
      path: Type.String({ description: "Path of the file, inside your working directory" }),
      caption: Type.Optional(Type.String({ description: "Short text shown under the image or file" })),
    }),
    async execute(_id: string, args: any) {
      const answer = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, isError });
      const file = resolve(process.cwd(), String(args.path ?? ""));
      const inside = relative(process.cwd(), file);
      if (!inside || inside.startsWith("..") || isAbsolute(inside)) return answer("Only files inside your working directory can be sent.", true);
      if (!existsSync(file) || !statSync(file).isFile()) return answer(`No such file: ${inside}`, true);
      if (statSync(file).size > MAX_SEND_BYTES) return answer(`File too large for Telegram (${megabytes(statSync(file).size)}, limit ${megabytes(MAX_SEND_BYTES)}).`, true);
      try {
        await deliver(file, typeof args.caption === "string" ? args.caption : "");
        return answer(`Sent to the person on Telegram: ${inside}`);
      } catch (error: any) {
        return answer(`Telegram refused the file: ${error.message}`, true);
      }
    },
  });

  if (WORKER) return;

  // --- « écrit… » tant qu'un run demandé par la personne est en cours ---
  let typing: ReturnType<typeof setInterval> | null = null;
  function stopTyping() {
    if (typing) clearInterval(typing);
    typing = null;
  }
  function startTyping() {
    if (typing) return;
    const since = Date.now();
    const beat = () => {
      if (Date.now() - since > TYPING_MAX_MS) return stopTyping();
      tg("sendChatAction", { chat_id: chatId(), action: "typing" }).catch(() => {});
    };
    beat();
    typing = setInterval(beat, TYPING_EVERY_MS);
  }

  // --- Sortie : la réponse finale, seulement pour un run qui vient de la personne ---
  let lastTurnText = "";
  let asked = false;
  pi.on("turn_end", (event: any) => {
    const text = assistantText(event?.message);
    if (text) lastTurnText = text;
  });
  pi.on("agent_settled", () => {
    stopTyping();
    if (asked) sendText(chatId(), lastTurnText || "Je n'ai pas pu répondre. Le détail est dans le terminal du dot.");
    dot.reply = undefined;
    lastTurnText = "";
    asked = false;
  });

  pi.registerCommand(NEW_COMMAND, {
    description: "Nouvelle conversation (demandée depuis Telegram)",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      const result = await ctx.newSession();
      sendText(chatId(), result.cancelled ? "La conversation en cours n'a pas pu être fermée." : "Nouvelle conversation.");
    },
  });

  // --- Fichiers reçus ---
  let vision = false;
  const sees = (model: any) => Array.isArray(model?.input) && model.input.includes("image");
  pi.on("model_select", (event: any) => {
    vision = sees(event?.model);
  });

  async function receive(file: Attachment, signal: AbortSignal): Promise<{ note: string; image?: { type: "image"; data: string; mimeType: string } }> {
    if (file.bytes > MAX_FILE_BYTES) throw new Error(`il pèse ${megabytes(file.bytes)}, et Telegram ne laisse pas un bot télécharger plus de ${megabytes(MAX_FILE_BYTES)}`);
    const remote = await tg("getFile", { file_id: file.id }, signal);
    const res = await fetch(`${FILE_API}/${remote.file_path}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
    if (!res.ok) throw new Error(`Telegram a répondu ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    mkdirSync(FILES, { recursive: true });
    const saved = join(FILES, fileName(FILES, file.name, remote.file_path ?? ""));
    writeFileSync(saved, data);
    const image = IMAGE_TYPES.has(file.mime);
    const note = `[Fichier reçu par Telegram, enregistré dans ${saved} (${file.mime || "type inconnu"}, ${megabytes(data.length)})${image && !vision ? ". C'est une image, mais le modèle actuel ne sait pas voir : dis-le si on te demande de la regarder" : ""}]`;
    return image && vision ? { note, image: { type: "image", data: data.toString("base64"), mimeType: file.mime } } : { note };
  }

  async function contentOf(msg: any, signal: AbortSignal): Promise<string | any[]> {
    const text = String(msg.text ?? msg.caption ?? "").trim();
    const file = attachmentOf(msg);
    if (!file) return text;
    try {
      const { note, image } = await receive(file, signal);
      const full = text ? `${text}\n\n${note}` : note;
      return image ? [{ type: "text", text: full }, image] : full;
    } catch (error: any) {
      if (signal.aborted) throw error;
      sendText(msg.chat.id, `Je n'ai pas pu récupérer votre fichier : ${error.message}.`);
      return text;
    }
  }

  function allowed(msg: any): boolean {
    const text = msg?.text ?? msg?.caption;
    if (!msg?.chat || msg.from?.is_bot || !((typeof text === "string" && text.trim()) || attachmentOf(msg))) return false;
    return msg.chat.type === "private" ? msg.chat.id === OWNER : msg.from?.id === OWNER;
  }

  // Le menu du bot : les commandes du canal, puis le registre du dot (ses commandes instantanées,
  // et celles des skills et extensions qu'il s'est écrits). Recalculé régulièrement : une commande
  // que le dot vient de se créer y apparaît d'elle-même.
  const CHANNEL_ONLY = [
    { command: "new", description: "Nouvelle conversation" },
    { command: "eteindre", description: "Éteindre le dot (le veilleur le rallume avec /allumer)" },
    { command: "allumer", description: "Allumer le dot (quand il est éteint)" },
  ];
  function menu() {
    const registry = (dot.channelCommands?.() ?? []).map((c) => ({ command: c.name, description: c.description.length >= 3 ? c.description.slice(0, 256) : "commande" }));
    return [...registry, ...CHANNEL_ONLY].slice(0, 100);
  }
  let menuPrint = "";
  let menuCheck = 0;
  async function refreshMenu(signal: AbortSignal) {
    if (Date.now() - menuCheck < 60_000) return;
    menuCheck = Date.now();
    const commands = menu();
    const print = JSON.stringify(commands);
    if (print === menuPrint) return;
    await tg("setMyCommands", { commands }, signal).then(() => (menuPrint = print)).catch(() => {});
  }

  // /eteindre attend la fin du lot de messages : un /allumer envoyé juste après l'annule (Telegram
  // livre parfois d'un coup des messages retardés).
  let stopAsked = false;
  const powerFile = () => join(HOME, "channel", "power.json");
  function askStop() {
    if (!stopAsked) return;
    stopAsked = false;
    mkdirSync(join(HOME, "channel"), { recursive: true });
    writeFileSync(powerFile(), JSON.stringify({ action: "stop", t: new Date().toISOString() }));
  }

  async function runCommand(chat: number, name: string, args: string, age = 0) {
    if (name === "start") return sendText(chat, "Bonjour. Écris-moi. /aide pour toutes les commandes.");
    if (name === "new") return pi.sendUserMessage(`/${NEW_COMMAND}`, { expandPromptTemplates: true });
    if (name === "eteindre") {
      // Comme /allumer chez le veilleur : un ordre vieux de plus de 10 minutes n'est pas suivi.
      if (age > STALE_COMMAND_SECONDS) return sendText(chat, `Ton /eteindre m'est parvenu avec ${Math.round(age / 60)} min de retard (Telegram) : je reste allumé. Renvoie /eteindre si tu veux toujours m'éteindre.`);
      // Le dot ne s'arrête pas lui-même (coffre compris) : il le demande au veilleur, sur la machine.
      let alive = false;
      try {
        alive = Date.now() - new Date(JSON.parse(readFileSync(join(HOME, "channel", "veilleur.json"), "utf8")).t).getTime() < 60_000;
      } catch {}
      if (!alive) return sendText(chat, "Je ne peux pas m'éteindre d'ici : le veilleur ne tourne pas sur ta machine (./dot veilleur install).");
      stopAsked = true;
      return sendText(chat, "Je m'éteins dans quelques secondes. /allumer pour me relancer.");
    }
    if (name === "allumer") {
      const pending = stopAsked || existsSync(powerFile());
      stopAsked = false;
      try {
        unlinkSync(powerFile());
      } catch {}
      return sendText(chat, pending ? "J'annule l'extinction : je reste allumé." : "Je suis allumé, je t'écoute.");
    }
    if (name === "suivre") return void follow(chat);
    const command = dot.channelCommands?.().find((c) => c.name === name);
    if (!command) return sendText(chat, `Commande inconnue : /${name}. /aide pour la liste.`);
    if (command.run) {
      const result = await command.run(args);
      sendText(chat, result.text);
      for (const file of result.files ?? []) await deliver(file).catch((e: any) => sendText(chat, `Envoi impossible : ${e.message}`));
      return;
    }
    // Une commande d'une extension ou d'un skill du dot : transmise à pi. Une extension peut répondre
    // directement à la personne avec globalThis.__dot.reply(texte).
    dot.reply = (text: string) => sendText(chat, text);
    asked = true;
    startTyping();
    pi.sendUserMessage(`/${command.pi} ${args}`.trim(), { expandPromptTemplates: true, deliverAs: "followUp" });
  }

  // /suivre : un seul message, mis à jour au fil du run (toutes les 4 s au plus, la limite de
  // Telegram est d'environ une modification par seconde). Sans run en cours, il attend le prochain
  // pendant 10 minutes. Un nouveau /suivre remplace le précédent.
  const LIVE = join(HOME, "channel", "live.json");
  let following = 0;
  async function follow(chat: number) {
    const me = ++following;
    const read = () => {
      try {
        return JSON.parse(readFileSync(LIVE, "utf8"));
      } catch {
        return null;
      }
    };
    const initial = read();
    const waitingFor = initial?.status === "running" ? initial.started : null;
    let shown = waitingFor ? initial.text : "Aucun run en cours. Je te montre le prochain s'il démarre dans les 10 minutes.";
    let messageId: number;
    try {
      messageId = (await tg("sendMessage", { chat_id: chat, text: shown, disable_web_page_preview: true })).message_id;
    } catch {
      return;
    }
    let started = waitingFor;
    const deadline = Date.now() + (waitingFor ? 0 : 10 * 60_000);
    const stopAt = Date.now() + 40 * 60_000;
    while (me === following && Date.now() < stopAt) {
      await new Promise((r) => setTimeout(r, 4000));
      const live = read();
      if (!started) {
        if (live?.status === "running") started = live.started;
        else if (Date.now() > deadline) {
          await tg("editMessageText", { chat_id: chat, message_id: messageId, text: "Aucun run n'a démarré ces 10 dernières minutes." }).catch(() => {});
          return;
        } else continue;
      }
      if (!live || live.started !== started) continue;
      if (live.text !== shown) {
        shown = live.text;
        await tg("editMessageText", { chat_id: chat, message_id: messageId, text: shown, disable_web_page_preview: true }).catch(() => {});
      }
      if (live.status !== "running") return;
    }
  }

  // --- Entrée : la file du bot, lue en continu ---
  let lastConflict = 0;
  let failingSince = 0;
  let failures = 0;
  let lastFailureLog = 0;
  async function poll(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await refreshMenu(signal);
        const updates: any[] = await tg("getUpdates", { offset: shared.offset, timeout: 50, allowed_updates: ["message"] }, signal);
        if (failingSince) {
          log("telegram.back", { seconds: Math.round((Date.now() - failingSince) / 1000), errors: failures });
          failingSince = 0;
          failures = 0;
        }
        for (const update of updates) {
          shared.offset = update.update_id + 1;
          const msg = update.message;
          if (!allowed(msg)) continue;
          shared.chat = msg.chat.id;
          const age = msg.date ? Math.max(0, Date.now() / 1000 - msg.date) : 0;
          if (age > LATE_SECONDS) log("telegram.late", { seconds: Math.round(age) });
          const slash = /^\/([\w-]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(String(msg.text ?? "").trim());
          if (slash && !attachmentOf(msg)) {
            await runCommand(msg.chat.id, slash[1].toLowerCase(), (slash[2] ?? "").trim(), age);
          } else {
            startTyping();
            const content = await contentOf(msg, signal);
            if (!content.length) continue;
            asked = true;
            pi.sendUserMessage(content, { expandPromptTemplates: true, deliverAs: "followUp" });
          }
        }
        askStop();
      } catch (error: any) {
        askStop(); // le lot est lu (offset avancé) : un /eteindre déjà accepté reste valable
        // Telegram injoignable ou qui coupe : noté au début, puis toutes les 10 minutes, et au retour.
        if (!signal.aborted) {
          failures++;
          if (!failingSince) failingSince = Date.now();
          if (Date.now() - lastFailureLog > 10 * 60_000) {
            lastFailureLog = Date.now();
            log("telegram.error", { error: String(error?.message ?? error).slice(0, 200), since: new Date(failingSince).toISOString() });
          }
        }
        // 409 Conflict : un autre programme lit le même bot (un autre agent avec le même jeton).
        // Les messages de la personne partent alors chez l'un ou chez l'autre.
        if (/conflict/i.test(String(error?.message)) && Date.now() - lastConflict > 10 * 60_000) {
          lastConflict = Date.now();
          log("telegram.conflict", { error: String(error.message).slice(0, 200) });
        }
        if (!signal.aborted) await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  // Un seul lecteur par processus, même après un rechargement des extensions (/dot-reload) :
  // l'ancien est arrêté avant de lancer le nouveau.
  let stop: AbortController | null = null;
  pi.on("session_start", (_event, ctx: any) => {
    vision = sees(ctx?.model);
    if (stop) return;
    if (!takeLock()) return ctx.ui.notify("Telegram : ce bot est déjà suivi par un autre pi.", "warning");
    (shared as any).poller?.abort();
    stop = (shared as any).poller = new AbortController();
    void poll(stop.signal);
  });
  pi.on("session_shutdown", () => {
    stop?.abort();
    stop = null;
    stopTyping();
    releaseLock();
  });
}
