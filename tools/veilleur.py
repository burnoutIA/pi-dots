#!/usr/bin/env python3
"""Le veilleur : allumer et éteindre les dots à distance, depuis Telegram. Un seul pour tous.

Il tourne sur la machine, hors des dots (service de session : ./dot veilleur install). Il suit les
dots connus de l'application (~/.local/share/dots/known) et, pour chacun qui a Telegram :
  - dot éteint : il écoute son bot à sa place. /allumer le lance ; tout autre message reçoit
    « je suis éteint » ;
  - dot allumé : il n'écoute pas son bot (un bot n'a qu'un lecteur : c'est le dot). Il surveille
    seulement la demande d'extinction que le dot lui transmet (/eteindre).
Un fil par dot. Un dot ajouté ou retiré est pris en compte dans la minute. Pour chaque dot, il
signale qu'il veille dans state/channel/veilleur.json et note ce qu'il fait au journal du dot.
"""

import hashlib
import json
import os
import subprocess
import threading
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLI = os.environ.get("DOT_CLI") or str(ROOT / "dot")
ENGINE = os.environ.get("DOT_ENGINE_BIN", "podman")
STALE_SECONDS = 600  # un /allumer plus vieux n'allume pas le dot
KNOWN = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "dots" / "known"


# Un bot n'a qu'un lecteur. Plusieurs dots sur un même bot (à éviter : ./dot doctor le signale) :
# un seul fil l'écoute, et dit lesquels le partagent.
CLAIMS: dict = {}  # jeton → dossier du dot dont le fil écoute ce bot
SHARERS: dict = {}  # jeton → {dossier: nom} des dots qui l'ont
LOCK = threading.Lock()


def now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class Watch(threading.Thread):
    """Le veilleur d'un dot."""

    def __init__(self, directory: Path, dotfile: Path):
        super().__init__(daemon=True)
        self.dir, self.dotfile = directory, dotfile
        self.name_ = dotfile.stem
        self.container = f"dot-{self.name_}-{hashlib.sha1(str(directory).encode()).hexdigest()[:6]}"
        state = directory / "state"
        self.channel, self.logs, self.state_file = state / "channel", state / "logs", state / "memory" / "state.json"
        self.stopping = threading.Event()
        self.owner, self.token = 0, ""
        self.config_mtime = None
        self.shared_logged = False
        self.was_running = None  # inconnu au lancement du veilleur : pas d'annonce
        self.listening = False
        self.poll_error = ""

    def log(self, kind: str, **data):
        try:
            self.logs.mkdir(parents=True, exist_ok=True)
            with (self.logs / f"{datetime.now():%Y-%m-%d}.jsonl").open("a", encoding="utf-8") as f:
                f.write(json.dumps({"t": now(), "role": "veilleur", "type": kind, **data}, ensure_ascii=False) + "\n")
        except OSError:
            pass

    def config(self) -> bool:
        """Identifiant et jeton, relus quand le fichier du dot change (./dot <dossier> telegram-config)."""
        try:
            mtime = self.dotfile.stat().st_mtime
        except OSError:
            return False
        if mtime != self.config_mtime:
            out = subprocess.run([CLI, str(self.dir), "telegram-config"], capture_output=True, text=True)
            lines = (out.stdout.splitlines() + ["", ""])[:2]
            self.forget_token()
            self.owner = int(lines[0].strip() or 0) if lines[0].strip().isdigit() else 0
            self.token = lines[1].strip()
            self.config_mtime = mtime
            if self.token:
                with LOCK:
                    SHARERS.setdefault(self.token, {})[self.dir] = self.name_
        return bool(self.owner and self.token)

    def claim(self) -> bool:
        """Ce fil écoute-t-il le bot (aucun autre dot éteint ne l'écoute déjà) ?"""
        with LOCK:
            holder = CLAIMS.get(self.token)
            if holder in (None, self.dir):
                CLAIMS[self.token] = self.dir
                return True
            return False

    def release(self):
        with LOCK:
            if self.token and CLAIMS.get(self.token) == self.dir:
                del CLAIMS[self.token]

    def forget_token(self):
        self.release()
        with LOCK:
            SHARERS.get(self.token, {}).pop(self.dir, None)

    def others(self) -> list:
        with LOCK:
            return sorted(n for d, n in SHARERS.get(self.token, {}).items() if d != self.dir)

    def telegram(self, method: str, params: dict, timeout: int = 30):
        req = urllib.request.Request(f"https://api.telegram.org/bot{self.token}/{method}", data=json.dumps(params).encode(), headers={"content-type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.load(r).get("result")

    def say(self, text: str):
        try:
            self.telegram("sendMessage", {"chat_id": self.owner, "text": text})
        except Exception:
            pass

    def running(self) -> bool:
        return is_running(self.dir, self.name_)

    def react(self, message_id: int, emoji: str):
        """Une réaction sur ton message : il est lu, c'est pris en compte."""
        try:
            self.telegram("setMessageReaction", {"chat_id": self.owner, "message_id": message_id, "reaction": [{"type": "emoji", "emoji": emoji}]})
        except Exception:
            pass

    def typing_while(self, done: threading.Event):
        """L'animation « en train d'écrire » de Telegram (elle dure 5 s) jusqu'à ce que ce soit fini."""
        while not done.is_set():
            try:
                self.telegram("sendChatAction", {"chat_id": self.owner, "action": "typing"}, timeout=10)
            except Exception:
                pass
            done.wait(4)

    def ready_since(self, since: float, limit: float = 60) -> bool:
        """Le dot est-il prêt (un signe de vie écrit après `since`) ? On attend au plus `limit` secondes."""
        end = time.time() + limit
        while time.time() < end and not self.stopping.is_set():
            try:
                alive = json.loads(self.state_file.read_text()).get("lastAlive")
                if alive and datetime.fromisoformat(alive.replace("Z", "+00:00")).timestamp() >= since:
                    return True
            except Exception:
                pass
            self.stopping.wait(1)
        return False

    def start_dot(self, message_id: int) -> bool:
        self.react(message_id, "👀")
        others = self.others()
        shared = f" (ce bot sert aussi à {', '.join(others)} : un bot par dot, pour choisir lequel tu allumes)" if others else ""
        self.say(f"J'allume {self.name_}…{shared}")
        done = threading.Event()
        threading.Thread(target=self.typing_while, args=(done,), daemon=True).start()
        began = time.time()
        try:
            error = self.dot("start")
            # Les conteneurs sont lancés ; le dot est prêt à répondre quand sa conversation a démarré.
            ready = not error and self.ready_since(began)
        finally:
            done.set()
        if error:
            self.log("watcher.start_failed", error=error[:500])
            self.react(message_id, "👎")
            self.say(f"Je n'arrive pas à allumer {self.name_} :\n{error[:800]}")
            return False
        self.log("watcher.start_dot", seconds=round(time.time() - began, 1), ready=ready)
        self.was_running = True
        self.react(message_id, "👍")
        self.say(f"✅ {self.name_} est allumé. Je t'écoute." if ready else f"✅ {self.name_} est lancé ; il met plus de temps que d'habitude à être prêt.")
        return True

    def bot_in_use(self) -> list:
        """Les autres dots de ce bot qui tournent : ils le lisent, le veilleur ne doit pas l'écouter."""
        with LOCK:
            sharers = [(d, n) for d, n in SHARERS.get(self.token, {}).items() if d != self.dir]
        return [n for d, n in sharers if is_running(d, n)]

    def dot(self, action: str) -> str:
        """L'action ; en cas d'échec, ses dernières lignes d'erreur (vide si elle a réussi)."""
        out = subprocess.run([CLI, str(self.dir), action], capture_output=True, text=True)
        if out.returncode == 0:
            return ""
        lines = [l for l in (out.stderr or out.stdout).splitlines() if l.strip() and not l.lstrip().startswith("at ")]
        return "\n".join(lines[-4:]) or f"code de sortie {out.returncode}"

    def run(self):
        self.log("watcher.start")
        offset = 0
        while not self.stopping.is_set():
            if not self.config():
                self.stopping.wait(60)  # pas (ou plus) de Telegram pour ce dot
                continue
            try:
                self.channel.mkdir(parents=True, exist_ok=True)
                (self.channel / "veilleur.json").write_text(json.dumps({"t": now()}))
            except OSError:
                pass

            # Le dot demande à être éteint (/eteindre sur Telegram).
            power = self.channel / "power.json"
            if power.exists():
                try:
                    action = json.loads(power.read_text()).get("action")
                except Exception:
                    action = None
                power.unlink(missing_ok=True)
                if action == "stop" and self.running():
                    self.dot("stop")
                    self.log("watcher.stop")
                    self.was_running = False
                    self.say(f"💤 {self.name_} est éteint. /allumer pour le relancer.")

            if self.running():
                offset = 0  # le dot lit lui-même ses messages ; on reprendra à sa suite
                self.listening = False
                self.was_running = True
                self.release()
                self.stopping.wait(3)  # deux petits fichiers lus : on peut regarder souvent
                continue

            # Il tournait, il ne tourne plus (l'app fermée, ./dot stop, une panne) : la personne le sait.
            if self.was_running:
                self.was_running = False
                self.log("watcher.saw_stop")
                self.say(f"💤 {self.name_} s'est éteint. Tes messages ne lui parviennent plus : /allumer pour le relancer.")
            self.was_running = False

            # Un autre dot de ce bot tourne (il le lit), ou un autre dot éteint l'écoute déjà.
            if self.bot_in_use() or not self.claim():
                self.release()
                if not self.shared_logged:
                    self.log("watcher.shared_bot", others=self.others())
                    self.shared_logged = True
                self.stopping.wait(10)
                continue

            # Dot éteint : le veilleur écoute son bot à sa place.
            if not self.listening:
                self.listening = True
                self.log("watcher.listen")  # il écoute le bot à la place du dot
            try:
                updates = self.telegram("getUpdates", {"offset": offset or None, "timeout": 25, "allowed_updates": ["message"]}, timeout=40) or []
                self.poll_error = ""
            except Exception as error:
                detail = str(getattr(error, "code", "") or error)[:200]
                if detail != self.poll_error:  # une fois par erreur, pas toutes les 10 s
                    self.poll_error = detail
                    self.log("watcher.telegram_error", error=detail)
                self.stopping.wait(10)
                continue
            for update in updates:
                offset = update["update_id"] + 1
                msg = update.get("message") or {}
                if (msg.get("from") or {}).get("id") != self.owner or msg.get("chat", {}).get("type") != "private":
                    continue
                text = (msg.get("text") or "").strip()
                age = time.time() - msg.get("date", time.time())
                if (text.startswith("/allumer") or text.startswith("/start")) and age > STALE_SECONDS:
                    # Telegram garde un message 24 h : un vieux /allumer (le veilleur était arrêté) n'allume rien.
                    self.say(f"J'ai reçu ton /allumer d'il y a {round(age / 60)} min, sans pouvoir le traiter à temps : {self.name_} reste éteint. Renvoie /allumer si tu le veux toujours.")
                    continue
                if text.startswith("/allumer") or text.startswith("/start"):
                    self.log("watcher.allumer", age=round(age, 1))  # l'âge du message à sa lecture
                    # On confirme la lecture avant d'allumer : sinon le dot relirait « /allumer ».
                    try:
                        self.telegram("getUpdates", {"offset": offset, "timeout": 0})
                    except Exception:
                        pass
                    if self.start_dot(msg.get("message_id", 0)):
                        break
                    continue
                self.say(f"💤 {self.name_} est éteint, ton message ne lui a pas été transmis. /allumer pour le relancer.")
        self.forget_token()


def is_running(directory: Path, name: str) -> bool:
    # Un dot qui s'arrête proprement le dit (state/channel/stopped) : vu tout de suite.
    if (directory / "state" / "channel" / "stopped").exists():
        return False
    # Le dot écrit un signe de vie toutes les 15 s : le lire ne coûte rien. Le moteur, en cas de doute.
    try:
        alive = json.loads((directory / "state" / "memory" / "state.json").read_text()).get("lastAlive")
        # 15 s entre deux signes : au-delà de 35, le dot est peut-être tombé ; le moteur le dit.
        if alive and time.time() - datetime.fromisoformat(alive.replace("Z", "+00:00")).timestamp() < 35:
            return True
    except Exception:
        pass
    container = f"dot-{name}-{hashlib.sha1(str(directory).encode()).hexdigest()[:6]}"
    out = subprocess.run([ENGINE, "inspect", "-f", "{{.State.Running}}", container], capture_output=True, text=True)
    return out.stdout.strip() == "true"


def known_dots() -> dict:
    """Dossier → fichier .dot, pour les dots connus qui existent encore."""
    dots = {}
    try:
        lines = KNOWN.read_text().splitlines()
    except FileNotFoundError:
        return dots
    for line in lines:
        if "\t" not in line:
            continue
        directory = Path(line.split("\t", 1)[1])
        files = list(directory.glob("*.dot"))
        if len(files) == 1:
            dots[directory] = files[0]
    return dots


def main():
    watches: dict = {}
    while True:
        current = known_dots()
        for directory, dotfile in current.items():
            if directory not in watches or not watches[directory].is_alive():
                watches[directory] = Watch(directory, dotfile)
                watches[directory].start()
        for directory in list(watches):
            if directory not in current:
                watches.pop(directory).stopping.set()
        time.sleep(60)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
