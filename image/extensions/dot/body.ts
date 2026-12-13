// Proprioception : ce que le dot sait de son corps sans avoir à le demander.
//
//   - une section fixe du prompt système, calculée une fois au démarrage : ses CPU et sa mémoire (les
//     limites du conteneur, lues dans les cgroups, pas celles de la machine), son disque, l'absence de
//     GPU, son nom, la machine de la personne et son nom, son modèle et où il tourne (la machine de la personne, son réseau ou internet) ;
//     recalculée quand la personne change de modèle ;
//   - une ligne d'état jointe à chaque message de la personne (un message caché, après le sien) :
//     l'heure, le remplissage du contexte, le run en cours ou en file, et une alerte si le disque ou la
//     mémoire manquent.
//
// La section ne change pas d'un tour à l'autre et la ligne d'état vient en fin de prompt : le cache du
// serveur de modèle reste valable (une section qui changerait à chaque message le perdrait).

import { availableParallelism, hostname } from "node:os";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { HOME, type State } from "./common.ts";

const CGROUP = process.env.DOT_CGROUP ?? "/sys/fs/cgroup";
const read = (name: string) => {
  try {
    return readFileSync(`${CGROUP}/${name}`, "utf8").trim();
  } catch {
    return "";
  }
};
const go = (bytes: number) => `${(bytes / 2 ** 30).toFixed(bytes < 10 * 2 ** 30 ? 1 : 0)} Go`;

// Les CPU que le conteneur obtient vraiment (cpu.max : quota et période), sinon ceux que Node voit.
export function cpus(): number {
  const [quota, period] = read("cpu.max").split(/\s+/);
  if (quota && quota !== "max" && Number(period) > 0) return Math.max(1, Math.round((Number(quota) / Number(period)) * 10) / 10);
  return availableParallelism();
}

// La mémoire du conteneur : plafond et usage, en octets ; null si elle n'est pas plafonnée ou illisible.
export function memory(): { max: number; used: number } | null {
  const max = Number(read("memory.max"));
  const used = Number(read("memory.current"));
  return Number.isFinite(max) && max > 0 ? { max, used: Number.isFinite(used) ? used : 0 } : null;
}

export function disk(): { total: number; free: number } | null {
  try {
    const s = statfsSync(HOME);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

// Un GPU visible dans le conteneur (le dot n'en reçoit aucun par défaut).
const GPU_DEVICES = (process.env.DOT_GPU_DEVICES ?? "/dev/nvidia0,/dev/kfd,/dev/dri").split(",").filter(Boolean);
export const hasGpu = () => GPU_DEVICES.some((d) => existsSync(d));

// Où tourne le modèle d'un fournisseur et ce qu'en dit la personne, d'après DOT_MODEL_INFO (écrit au
// lancement, depuis le .dot : jamais l'adresse du serveur ni sa clé).
export function modelPlace(provider?: string): string {
  let info: Record<string, { place?: string; description?: string }> = {};
  try {
    info = JSON.parse(process.env.DOT_MODEL_INFO || "{}");
  } catch {}
  const { place, description } = (provider && info[provider]) || {};
  const label = provider ? ` The provider's name (${provider}) is only a label.` : "";
  const where =
    place === "machine"
      ? "It runs on the person's own machine, outside your container: it shares that machine's GPU with whatever else the person runs there."
      : place === "reseau"
        ? "It runs on a server of the person's local network, outside your container."
        : place === "internet"
          ? "It is a remote service reached over the internet: it does not use the person's hardware."
          : "It runs outside your container; you do not know where.";
  return `${where}${label}${description ? ` The person describes this model server so: « ${description} »` : ""}`;
}

// La machine de la personne, relevée par ./dot à chaque démarrage (DOT_HOST_*), et son nom : DOT_PERSON
// s'il est réglé, sinon le nom de son compte sur la machine.
export function hostSection(): string {
  const e = process.env;
  const facts = [
    e.DOT_HOST_OS,
    e.DOT_HOST_CPU && `CPU ${e.DOT_HOST_CPU}`,
    e.DOT_HOST_RAM && `${e.DOT_HOST_RAM} of RAM`,
    e.DOT_HOST_GPUS && `GPU: ${e.DOT_HOST_GPUS.split(";").join(", ")}`,
    e.DOT_HOST_LOCALE && `language setting ${e.DOT_HOST_LOCALE}`,
  ].filter(Boolean);
  const machine = facts.length
    ? `The person's machine, the host of your container (read when you were started): ${facts.join("; ")}. It is theirs, not yours: none of its GPUs is in your container, and its software is not installed in it.`
    : "The person's machine is not your container: you know nothing of its hardware or software unless they tell you. Never take their machine, their GPU or their models for yours, or the reverse.";
  const person = e.DOT_PERSON
    ? `The person's name: ${e.DOT_PERSON}.`
    : e.DOT_HOST_ACCOUNT
      ? `The name on the person's account is « ${e.DOT_HOST_ACCOUNT} »: maybe a login, not their first name. If you need their name and your memory does not have it, ask once and remember it.`
      : "";
  return [machine, person].filter(Boolean).join(" ");
}

// La section fixe du prompt système.
export function bodySection(model?: { provider?: string; id?: string }): string {
  const mem = memory();
  const d = disk();
  const lines = [
    `You are the dot named ${process.env.DOT_NAME || hostname()}.`,
    `Your container (its limits, not the host's): ${cpus()} CPU${mem ? `, ${go(mem.max)} of memory` : ""}${d ? `; /dot is on a ${go(d.total)} disk shared with the host` : ""}. ${hasGpu() ? "A GPU is visible in it." : "No GPU: no model, image or video generation runs here; such work needs a remote service or the person's own hardware."} Size parallel work, builds and downloads to that.`,
    hostSection(),
    `Your model${model?.id ? ` (${model.provider}/${model.id})` : ""} is reached through the vault gateway. ${modelPlace(model?.provider)} It serves your conversation and your work runs one call at a time: a long job you start in the conversation delays your runs, and the reverse.`,
    `Time zone: ${process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone}. Each message from the person comes with a [dot:état] line: the current date and time, how full your context is, the work run in progress, and low disk or memory. Use it instead of guessing; it is not part of what the person said.`,
  ];
  return lines.join("\n");
}

const minutes = (iso: string, at: Date) => Math.max(0, Math.round((at.getTime() - new Date(iso).getTime()) / 60_000));

// La ligne d'état d'un message de la personne. contextPercent : le contexte de la conversation déjà
// rempli (pi le donne ; inconnu juste après un compactage).
export function statusLine(state: State, at = new Date(), contextPercent?: number | null): string {
  const when = at.toLocaleString("fr-FR", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const parts = [when];
  if (contextPercent != null && Number.isFinite(contextPercent)) parts.push(`contexte rempli à ${Math.round(contextPercent)} %`);
  if (state.running) parts.push(`un run tourne : ${state.running.label.replace(/\s+/g, " ").slice(0, 80)} (depuis ${minutes(state.running.since, at)} min)`);
  // L'événement en cours reste en tête de file jusqu'à sa fin : il n'est pas compté deux fois.
  const events = state.events ?? [];
  const queued = events.filter((e, i) => !(i === 0 && state.running?.label.startsWith(e.kind))).length;
  if (queued) parts.push(`${queued} événement${queued > 1 ? "s" : ""} en file`);
  if (state.paused) parts.push("autonomie en pause");
  if (state.modelDown) parts.push(`modèle injoignable depuis ${minutes(state.modelDown.since, at)} min`);
  const d = disk();
  if (d && d.free < 5 * 2 ** 30) parts.push(`disque presque plein : ${go(d.free)} libres`);
  const mem = memory();
  if (mem && mem.used / mem.max > 0.85) parts.push(`mémoire à ${Math.round((mem.used / mem.max) * 100)} %`);
  return `[dot:état] ${parts.join(" · ")}`;
}
