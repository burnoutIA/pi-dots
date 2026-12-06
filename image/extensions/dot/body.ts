// Proprioception : ce que le dot sait de son corps sans avoir à le demander.
//
//   - une section fixe du prompt système, calculée une fois au démarrage : ses CPU et sa mémoire (les
//     limites du conteneur, lues dans les cgroups, pas celles de la machine), son disque, son modèle ;
//   - une ligne d'état jointe à chaque message de la personne (un message caché, après le sien) :
//     l'heure, le run en cours ou en file, et une alerte si le disque ou la mémoire manquent.
//
// La section ne change pas d'un tour à l'autre et la ligne d'état vient en fin de prompt : le cache du
// serveur de modèle reste valable (une section qui changerait à chaque message le perdrait).

import { availableParallelism } from "node:os";
import { readFileSync, statfsSync } from "node:fs";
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

// La section fixe du prompt système.
export function bodySection(model?: { provider?: string; id?: string }): string {
  const mem = memory();
  const d = disk();
  const lines = [
    `Your container (its limits, not the host's): ${cpus()} CPU${mem ? `, ${go(mem.max)} of memory` : ""}${d ? `; /dot is on a ${go(d.total)} disk shared with the host` : ""}. Size parallel work, builds and downloads to that.`,
    `Your model${model?.id ? ` (${model.provider}/${model.id})` : ""} serves your conversation and your work runs one call at a time: a long job you start in the conversation delays your runs, and the reverse.`,
    `Time zone: ${process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone}. Each message from the person comes with a [dot:état] line: the current date and time, the work run in progress, and low disk or memory. Use it instead of guessing; it is not part of what the person said.`,
  ];
  return lines.join("\n");
}

const minutes = (iso: string, at: Date) => Math.max(0, Math.round((at.getTime() - new Date(iso).getTime()) / 60_000));

// La ligne d'état d'un message de la personne.
export function statusLine(state: State, at = new Date()): string {
  const when = at.toLocaleString("fr-FR", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const parts = [when];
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
