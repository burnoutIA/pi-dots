// Le registre des outils : chaque appel d'outil (conversation et runs) est déclaré au coffre, qui le
// note dans son registre, hors de portée du dot (.journal/ à la racine du dossier du dot).
//
// Trois lignes possibles par appel : `call` (l'outil et ses arguments, au départ), `suspect` (le
// détecteur d'injection a signalé son résultat), `result` (fini : erreur ou non, taille, durée).
// Un numéro de séquence par processus : un trou dans la suite dit qu'une déclaration s'est perdue.
//
// Rien n'attend le coffre : un appel d'outil n'est jamais retardé ni bloqué par le registre. Un coffre
// injoignable est noté une fois au journal du dot (audit.lost), puis à son retour.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { log } from "./log.ts";

const VAULT = (process.env.DOT_VAULT ?? "http://dot-vault:8080").replace(/\/$/, "");
const ROLE = process.env.DOT_ROLE === "worker" ? "run" : "conversation";
const INPUT_CHARS = 4000;

// Les arguments, en clair mais bornés : le contenu d'un fichier écrit n'est pas recopié, sa taille l'est.
export function summarize(tool: string, input: any): string {
  const i = input ?? {};
  if (tool === "write") return JSON.stringify({ path: i.path, chars: String(i.content ?? "").length });
  if (tool === "edit") return JSON.stringify({ path: i.path, edits: Array.isArray(i.edits) ? i.edits.length : 1 });
  const text = typeof i === "string" ? i : JSON.stringify(i);
  return text.length > INPUT_CHARS ? `${text.slice(0, INPUT_CHARS)}…[+${text.length - INPUT_CHARS}]` : text;
}

const shared = () => ((globalThis as any).__dotAudit ??= { seq: 0, lost: false, started: new Map<string, number>() }) as { seq: number; lost: boolean; started: Map<string, number> };
// La session au sens du coffre (celle des injections), pour croiser avec les expositions.
const session = () => (globalThis as any).__dotInjection?.session ?? `${ROLE}-${process.pid}`;

function send(body: Record<string, unknown>) {
  const st = shared();
  const payload = { role: ROLE, pid: process.pid, session: session(), piSession: process.env.DOT_SESSION || undefined, seq: ++st.seq, ...body };
  fetch(`${VAULT}/_vault/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) })
    .then((res) => {
      if (!res.ok) throw new Error(`coffre : ${res.status}`);
      if (st.lost) {
        st.lost = false;
        log("audit.back", { seq: payload.seq });
      }
    })
    .catch((error) => {
      if (st.lost) return;
      st.lost = true;
      log("audit.lost", { seq: payload.seq, tool: body.tool, error: String(error?.message ?? error).slice(0, 200) });
    });
}

// Un résultat signalé par le détecteur d'injection (appelé par injection.ts).
export function auditSuspect(id: string | undefined, tool: string, verdict: { level?: string; score?: number; strong?: boolean }) {
  send({ phase: "suspect", id, tool, level: verdict.level, score: Math.round((verdict.score ?? 0) * 100) / 100, exposes: !!verdict.strong });
}

export function audit(pi: ExtensionAPI) {
  if (process.env.DOT_AUDIT === "off") return;
  const st = shared();
  pi.on("tool_call", (event: any) => {
    st.started.set(event.toolCallId, Date.now());
    send({ phase: "call", id: event.toolCallId, parent: event.parentToolCallId, tool: event.toolName, input: summarize(event.toolName, event.input) });
  });
  pi.on("tool_result", (event: any) => {
    const since = st.started.get(event.toolCallId);
    st.started.delete(event.toolCallId);
    const chars = (event.content ?? []).reduce((n: number, c: any) => n + (typeof c?.text === "string" ? c.text.length : 0), 0);
    send({ phase: "result", id: event.toolCallId, parent: event.parentToolCallId, tool: event.toolName, error: !!event.isError, chars, ms: since ? Date.now() - since : undefined });
  });
}
