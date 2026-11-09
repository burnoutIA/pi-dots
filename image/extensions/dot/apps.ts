// Les apps du dot (voir docs/secrets-apps.md) : des serveurs MCP qui tournent dans dot-outils, hors de
// sa portée, avec leurs secrets. Celles qui sont en marche sont déclarées à pi, sans redémarrage :
// leurs fonctions arrivent comme des outils (mcp__app-<nom>__<fonction>).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { log } from "./log.ts";

const OUTILS = (process.env.DOT_OUTILS ?? "http://dot-outils:8090").replace(/\/$/, "");
const EVERY_MS = Number(process.env.DOT_APPS_POLL_MS ?? 60_000);

export function apps(pi: ExtensionAPI) {
  const known = new Map<string, string>(); // nom → empreinte
  let timer: ReturnType<typeof setInterval> | null = null;

  async function refresh() {
    let list: { name: string; description?: string; hash: string; url: string }[];
    try {
      const res = await fetch(`${OUTILS}/apps`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return;
      list = (await res.json()).apps ?? [];
    } catch {
      return; // dot-outils pas encore là : au prochain tour
    }
    const now = new Map(list.map((a) => [a.name, a]));
    for (const [name] of known) {
      if (now.get(name)?.hash === known.get(name)) continue;
      pi.unregisterMcpServer(`app-${name}`);
      known.delete(name);
      log("app.removed", { app: name });
    }
    for (const a of list) {
      if (known.has(a.name)) continue;
      pi.registerMcpServer(`app-${a.name}`, { url: `${OUTILS}${a.url}`, description: a.description ?? `app ${a.name}`, exposure: "direct", timeout: 120 } as any);
      known.set(a.name, a.hash);
      log("app.added", { app: a.name });
    }
  }

  pi.on("session_start", () => {
    void refresh();
    if (timer) clearInterval(timer);
    timer = setInterval(() => void refresh(), EVERY_MS);
  });
  pi.on("session_shutdown", () => {
    if (timer) clearInterval(timer);
    timer = null;
  });
}
