#!/usr/bin/env python3
"""Lire le journal du dot (state/logs/AAAA-MM-JJ.jsonl) depuis la machine hôte.

  ./dot journal                  aujourd'hui
  ./dot journal 2026-10-21       un autre jour
  ./dot journal -p               seulement les problèmes (échecs, boucles, blocages, plantages)
  ./dot journal -f               suivre en direct
  ./dot journal --runs           un run par ligne : début, fin, durée, résultat
  ./dot journal --reseau         avec chaque sortie réseau du dot (vue par le coffre)
  ./dot journal --outils         chaque appel d'outil, d'après le registre du coffre (.journal/,
                                 hors de portée du dot : il ne peut ni le modifier ni l'effacer)
"""

import json
import os
import sys
import time
from datetime import date, datetime
from pathlib import Path

STATE = Path(os.environ.get("DOT_STATE") or Path(__file__).resolve().parent.parent / "state")
LOGS = STATE / "logs"
# Le registre du coffre : à la racine du dossier du dot, à côté de state/ (que le dot, lui, peut réécrire).
REGISTRY = STATE.parent / ".journal"
PROBLEMS = {"telegram.conflict", "notify.blocked", "model.down", "model.up", "loop.suspect", "run.capped", "todo.stuck", "heartbeat.error", "pi.exit", "schedule.skipped", "net.denied", "net.error", "oauth.error", "injection.suspect", "injection.detector", "injection.held", "injection.held.lost", "injection.signal", "injection.reverted", "injection.guard", "injection.apply.failed", "app.refused", "app.failed", "app.exit", "app.secret.denied", "outils.vault", "app.cve", "app.review.error"}


def hour(iso: str) -> str:
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone().strftime("%H:%M:%S")


def duration(seconds) -> str:
    seconds = int(seconds or 0)
    if seconds < 60:
        return f"{seconds} s"
    if seconds < 3600:
        return f"{seconds // 60} min {seconds % 60:02d}"
    return f"{seconds // 3600} h {seconds % 3600 // 60:02d}"


def tools(e) -> str:
    items = sorted((e.get("tools") or {}).items(), key=lambda kv: -kv[1])
    return ", ".join(f"{name}×{n}" for name, n in items[:6]) or "aucun"


def short(text, n=110) -> str:
    text = str(text or "")
    return text if len(text) <= n else text[: n - 1] + "…"


def is_problem(e) -> bool:
    return e["type"] in PROBLEMS or (e["type"] == "run.end" and not e.get("ok"))


def describe(e) -> str:
    t = e["type"]
    if t == "run.start":
        return f"▶ run {e.get('kind')} · {short(e.get('label'))}  [{e.get('session')}]"
    if t == "run.end":
        state = "ok" if e.get("ok") else "ÉCHEC"
        if e.get("timedOut"):
            state = "ARRÊTÉ (trop long)"
        line = (f"■ run fini {state} · {duration(e.get('durationS'))} · {e.get('turns', 0)} tours · "
                f"{e.get('toolCalls', 0)} outils ({tools(e)}) · {round((e.get('tokensIn', 0) + e.get('tokensOut', 0)) / 1000)}k jetons")
        if e.get("maxRepeat", 0) >= 3:
            line += f" · même appel répété {e['maxRepeat']}×"
        if e.get("modelUnavailable"):
            line += " · modèle injoignable (non compté)"
        elif e.get("error"):
            line += f"\n           erreur : {e['error'][:300]}"
        return line
    if t == "loop.suspect":
        return f"⚠ BOUCLE {'arrêtée' if e.get('stopped') else 'probable'} après {duration(e.get('sinceStartS'))} : {e.get('call')} répété {e.get('repeat')}× · {short(e.get('label'), 60)}"
    if t == "run.capped":
        return f"⚠ PLAFOND : run arrêté à {e.get('tokens')} jetons ({e.get('turns')} tours) · {short(e.get('label'), 60)}"
    if t == "run.checkpoint":
        return f"· point d'étape ({e.get('reason')}, tour {e.get('turns')})" if not e.get("error") else f"· point d'étape impossible : {e.get('error')}"
    if t == "model.wait":
        return f"· {'la conversation' if e.get('caller') == 'conversation' else 'un run'} attend le modèle {duration(round(e.get('waitedMs', 0) / 1000))}"
    if t == "model.hold":
        return f"⚠ appel au modèle trop long ({e.get('caller')}) : sa place dans la file est rendue"
    if t == "todo.stuck":
        return f"⚠ BLOQUÉ : todo {e.get('todo')} ({e.get('reason')})"
    if t == "plan.change":
        what = short(e.get("text") or e.get("title") or e.get("status") or "", 90)
        target = e.get("todo") or e.get("objective")
        return f"· {e.get('tool')} {e.get('action')} {target} {what}".rstrip()
    if t == "plan.unchanged":
        when = f"réexaminé dans {e['recheckInMin']} min" if e.get("recheckInMin") else "en attente d'un changement"
        return f"· plan inchangé pour {e.get('objective')} : {when}"
    if t == "event.queued":
        detail = e.get("schedule") or e.get("watch") or e.get("file") or ""
        late = f" (en retard de {e['lateMin']} min)" if e.get("lateMin", 0) > 15 else ""
        return f"↓ événement {e.get('kind')} {detail}{late}"
    if t == "schedule.skipped":
        return f"⚠ tâche {e.get('schedule')} sautée (en retard de {e.get('lateMin')} min, sans rattrapage)"
    if t == "telegram.conflict":
        return "⚠ conflit Telegram : un autre programme lit le même bot (tes messages peuvent partir chez lui)"
    if t == "budget.set":
        return f"⚙ outils passés en {e.get('exposure')} : {', '.join(e.get('tools') or [])}"
    if t == "memory.remember":
        return f"🧠 retenu : {e.get('fact')}"
    if t == "memory.forget":
        return f"🧠 oublié : {e.get('match')}"
    if t == "skills.broken":
        return f"⚠ skills non chargés (en-tête manquant) : {', '.join(e.get('skills') or [])}"
    if t == "app.requested":
        return f"🧩 app {e.get('app')} : cadre respecté, en relecture"
    if t == "app.review.start":
        return f"🔎 app {e.get('app')} : relecture ({e.get('model')})"
    if t == "app.review":
        reasons = e.get("raisons") or []
        return f"🔎 app {e.get('app')} : relecture {e.get('verdict')}" + (f" · {short('; '.join(reasons), 200)}" if reasons else "")
    if t == "app.review.error":
        return f"⚠ app {e.get('app')} : relecture en erreur · {short(e.get('error'), 150)}"
    if t == "app.cve":
        return f"⚠ app {e.get('app')} : vulnérabilité publiée · {short(', '.join(e.get('vulns') or []), 200)}"
    if t == "app.removed":
        return f"🧩 app {e.get('app')} coupée par la personne"
    if t == "app.refused":
        return f"🧩 app {e.get('app')} refusée : {short(e.get('reason'), 150)}"
    if t == "app.start":
        return f"🧩 app {e.get('app')} en marche"
    if t == "app.stop":
        return f"🧩 app {e.get('app')} arrêtée"
    if t == "app.failed":
        return f"⚠ app {e.get('app')} : ne démarre pas · {short(e.get('error'), 200)}"
    if t == "app.exit":
        return f"⚠ app {e.get('app')} s'est arrêtée (code {e.get('code')}) : relancée dans 30 s"
    if t == "app.secret":
        return f"🔑 app {e.get('app')} : a reçu {e.get('secret')}"
    if t == "app.secret.denied":
        return f"⛔ app {e.get('app')} : {e.get('secret')} refusé (pas un secret rempli et rattaché à elle)"
    if t == "outils.vault":
        return f"⚠ dot-outils ne joint pas le coffre : {short(e.get('error'), 150)}"
    if t == "mail.read":
        return f"✉ coffre : mails lus ({e.get('action')} {e.get('folder', '')}, {e.get('count')}) sur {e.get('host')}"
    if t == "injection.suspect":
        what = "CONTENU SUSPECT" if e.get("exposes", True) else "contenu peut-être suspect (averti, session non exposée)"
        return f"⚠ {what} ({e.get('level')}, {e.get('score')}) dans {e.get('tool')} : « {short(e.get('excerpt'), 100)} » · {short(e.get('source'), 80)}"
    if t == "injection.exposed":
        return f"⚠ session exposée ({e.get('by')}, {e.get('session')}) : ses changements du dot seront mis de côté"
    if t == "injection.held":
        return f"⏸ MIS DE CÔTÉ ({e.get('id')}) : {e.get('tool')} {short(e.get('input'), 120)}"
    if t == "injection.held.lost":
        return f"⏸ non fait (coffre injoignable, rien de gardé) : {e.get('tool')}"
    if t == "injection.signal":
        return f"⚠ le coffre n'a pas pu être prévenu d'une session exposée : {short(e.get('error'), 120)}"
    if t == "injection.reverted":
        return f"⏸ RETIRÉ ({e.get('id')}) : changements d'une session exposée, mis en quarantaine · " + " ; ".join((e.get("changes") or [])[:5])
    if t == "injection.accepted":
        return f"✔ accepté par la personne ({e.get('id')}) : {e.get('tool') or e.get('kind')}"
    if t == "injection.refused":
        return f"· refusé par la personne ({e.get('id')})"
    if t == "injection.applied":
        return f"✔ changement accepté, fait ({e.get('id')}) : {e.get('tool')}"
    if t == "injection.apply.failed":
        return f"⚠ changement accepté, échoué ({e.get('id')}) : {e.get('tool')} · {short(e.get('result'), 120)}"
    if t == "injection.guard":
        return f"⚠ gardien du coffre en erreur : {short(e.get('error'), 150)}"
    if t == "injection.resumed":
        return "· la conversation reprend exposée (avant le redémarrage)"
    if t == "injection.idle":
        return f"· conversation exposée sans échange depuis {e.get('minutes')} min : remplacée par une neuve"
    if t == "injection.cleared":
        return f"· nouvelle conversation : la session n'est plus exposée"
    if t == "injection.detector":
        return f"⚠ détecteur d'injection indisponible : {short(e.get('error'), 150)}"
    if t == "notify.blocked":
        return f"⛔ notify bloqué ({e.get('reason')}) : {e.get('text', '')[:80]}"
    if t == "model.down":
        return f"⚠ modèle injoignable (essai {e.get('tries')}) : travail en attente, nouvel essai dans {e.get('retryInMin')} min · {e.get('error', '')[:120]}"
    if t == "model.up":
        return f"✅ modèle de retour après {e.get('downForMin')} min : reprise du travail"
    if t == "secret.requested":
        return f"🔐 secrets de l'app {e.get('app')} demandés à la personne : {', '.join(e.get('names') or [])}"
    if t == "secret.saved":
        return f"🔐 secrets de l'app {e.get('app')} enregistrés : {', '.join(e.get('names') or [])}" + (" (dans le fichier)" if e.get("byHand") else "")
    if t == "secret.expired":
        return f"🔐 demande de secret expirée sans réponse : {', '.join(e.get('names') or [])}"
    if t == "secret.cancelled":
        return f"🔐 demande de secret refusée par la personne : {', '.join(e.get('names') or [])}"
    if t in ("secret.request", "oauth.refresh"):
        return ""
    if t == "oauth.error":
        return f"⚠ coffre : jeton {e.get('secret')} non renouvelé ({e.get('error')} {e.get('detail') or ''})"
    if t == "net.denied":
        return f"⛔ coffre : refusé {e.get('method', '')} {e.get('host') or e.get('route') or e.get('url', '')} ({e.get('error')})".replace("  ", " ")
    if t == "net.error":
        return f"⚠ coffre : erreur {e.get('method', '')} {e.get('host') or e.get('route') or e.get('url', '')} ({e.get('error') or e.get('status')})"
    if t == "net.out":
        return f"→ sortie {e.get('method')} {e.get('host')}:{e.get('port')}"
    if t == "vault.start":
        return f"● coffre démarré (secrets : {', '.join(e.get('secrets') or e.get('routes') or []) or 'aucun'})"
    if t == "notify":
        return f"✉ notify ({e.get('channel')}) : {e.get('text')}"
    if t == "pi.exit":
        hint = " (tué : mémoire ?)" if e.get("code") == 137 else ""
        return f"⚠ le pi de la conversation s'est arrêté, code {e.get('code')}{hint}, après {duration(e.get('uptimeS'))}"
    if t == "heartbeat.error":
        return f"⚠ erreur du battement : {e.get('error', '')[:300]}"
    if t == "conversation.start":
        extra = []
        if e.get("interrupted"):
            extra.append(f"run interrompu : {e['interrupted']}")
        if e.get("todosInProgress"):
            extra.append(f"todos à reprendre : {', '.join(e['todosInProgress'])}")
        if e.get("paused"):
            extra.append("autonomie en pause")
        return "● conversation démarrée" + (f" ({'; '.join(extra)})" if extra else "")
    labels = {
        "environment.start": "● environnement démarré",
        "environment.stop": "● environnement arrêté",
        "conversation.stop": "● conversation arrêtée",
        "vault.stop": "● coffre arrêté",
        "watcher.start": "● veilleur démarré",
        "watcher.stop": "⏻ dot éteint à distance (/eteindre)",
        "watcher.start_dot": "⏻ dot allumé à distance (/allumer)",
        "autonomy.pause": "⏸ autonomie en pause",
        "autonomy.resume": "▶ autonomie reprise",
    }
    return labels.get(t, f"{t} {json.dumps({k: v for k, v in e.items() if k not in ('t', 'type', 'role', 'pid')}, ensure_ascii=False)}")


# Le registre : les appels d'outils. Chaque processus numérote ses déclarations : un numéro absent
# est une déclaration perdue (coffre injoignable, ou effacée côté dot avant l'envoi).
SEEN = {}


def describe_tool(e) -> str:
    t = e["type"]
    if e.get("seq") is not None:
        SEEN.setdefault((e.get("role"), e.get("pid")), set()).add(e["seq"])
    who = "conv" if e.get("role") == "conversation" else "run "
    nested = " ↳" if e.get("parent") else ""
    if t == "tool.call":
        return f"{who}{nested} {e.get('tool')} {short(e.get('input'), 160)}"
    if t == "tool.result" and e.get("error"):
        return f"{who}{nested}   ✖ {e.get('tool')} en erreur ({duration(round((e.get('ms') or 0) / 1000))})"
    if t == "tool.suspect":
        what = "EXPOSE LA SESSION" if e.get("exposes") else "averti"
        return f"{who}{nested}   ⚠ résultat suspect ({e.get('level')}, {e.get('score')}) : {what}"
    return ""


def gaps():
    for (role, pid), seen in sorted(SEEN.items(), key=lambda kv: str(kv[0])):
        missing = max(seen) - len(seen) - (min(seen) - 1)
        if missing > 0:
            print(f"⚠ {role} (processus {pid}) : {missing} déclaration(s) manquante(s) entre les n° {min(seen)} et {max(seen)}")


def read(path: Path):
    if not path.exists():
        return
    with path.open(encoding="utf-8") as f:
        for line in f:
            try:
                yield json.loads(line)
            except json.JSONDecodeError:
                continue


def show(e, problems_only: bool):
    if TOOLS:
        if e["type"] == "net.out" and NETWORK:
            print(f"{hour(e['t'])}  {describe(e)}")
        elif e["type"].startswith("tool."):
            text = describe_tool(e)
            if text and not (problems_only and e["type"] == "tool.call"):
                print(f"{hour(e['t'])}  {text}")
        return
    if problems_only and not is_problem(e):
        return
    if e["type"] == "net.out" and not NETWORK:
        return
    text = describe(e)
    if text:
        print(f"{hour(e['t'])}  {text}")


def runs(path: Path):
    open_runs = {}
    print("début     fin       durée       résultat  outils  run")
    for e in read(path):
        key = (e.get("session"), e.get("todo"), e.get("kind"))
        if e["type"] == "run.start":
            open_runs[key] = e
        elif e["type"] == "run.end":
            start = open_runs.pop(key, None)
            state = "ok" if e.get("ok") else ("trop long" if e.get("timedOut") else "échec")
            loop = " ⚠ boucle" if e.get("maxRepeat", 0) >= 5 else ""
            print(f"{hour(start['t']) if start else '?':9} {hour(e['t']):9} {duration(e.get('durationS')):11} {state:9} "
                  f"{e.get('toolCalls', 0):6}  {short(e.get('label'), 70)}{loop}")
    for e in open_runs.values():
        print(f"{hour(e['t']):9} {'—':9} {'—':11} {'en cours / coupé':9}        {short(e.get('label'), 70)}")


NETWORK = "--reseau" in sys.argv
TOOLS = "--outils" in sys.argv


def main(args):
    global LOGS
    if TOOLS:
        LOGS = REGISTRY
    day = next((a for a in args if not a.startswith("-")), date.today().isoformat())
    path = LOGS / f"{day}.jsonl"
    problems_only = "-p" in args or "--problemes" in args
    if "--runs" in args:
        return runs(path)
    if not path.exists() and "-f" not in args:
        days = sorted(p.stem for p in LOGS.glob("*.jsonl"))
        print(f"Pas de journal pour le {day}." + (f" Jours disponibles : {', '.join(days[-10:])}" if days else ""))
        return
    for e in read(path):
        show(e, problems_only)
    if TOOLS:
        gaps()
    if "-f" in args:
        position = path.stat().st_size if path.exists() else 0
        while True:
            time.sleep(1)
            today = LOGS / f"{date.today().isoformat()}.jsonl"
            if today != path:
                path, position = today, 0
            if not path.exists() or path.stat().st_size <= position:
                continue
            with path.open(encoding="utf-8") as f:
                f.seek(position)
                while True:
                    line = f.readline()
                    if not line.endswith("\n"):  # ligne pas encore complète : on la relira
                        break
                    position = f.tell()
                    try:
                        show(json.loads(line), problems_only)
                    except json.JSONDecodeError:
                        pass


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except KeyboardInterrupt:
        pass
