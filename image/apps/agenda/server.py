#!/usr/bin/env python3
"""L'app agenda : un serveur MCP (stdio) qui lit un agenda CalDAV en lecture seule, pour le dot.

Le serveur et les noms de ses secrets sont dans config.json (le dot les règle en installant l'app) ;
les valeurs viennent de la porte de dot-outils, au moment de chaque lecture. Les requêtes ne font
que lire : PROPFIND (découverte, liste) et REPORT (recherche d'événements).

Pièges connus (iCloud) : le time-range d'un REPORT doit être imbriqué dans un comp-filter
VCALENDAR/VEVENT (sinon HTTP 500) et ses dates au format de base 20261024T000000Z (sinon HTTP 412).
"""

import base64
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

NS = {"d": "DAV:", "C": "urn:ietf:params:xml:ns:caldav"}
HERE = Path(__file__).resolve().parent
CONFIG = json.loads((HERE / "config.json").read_text(encoding="utf-8"))
JOURS = ["lun.", "mar.", "mer.", "jeu.", "ven.", "sam.", "dim."]

# La porte des secrets est locale (dot-outils) ; tout le reste sort par le proxy du coffre.
_direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_web = urllib.request.build_opener()


def secret(name):
    req = urllib.request.Request(f"{_env('DOT_SECRETS_URL')}/{urllib.parse.quote(name)}", headers={"Authorization": f"Bearer {_env('DOT_APP_TOKEN')}"})
    try:
        with _direct.open(req, timeout=10) as r:
            return r.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"le secret {name} n'est pas disponible ({e.code})") from None


def _env(name):
    return os.environ.get(name, "")


def auth():
    pair = f"{secret(CONFIG['user'])}:{secret(CONFIG['password'])}".encode("utf-8")
    return "Basic " + base64.b64encode(pair).decode("ascii")


def request(url, method, body, depth, authorization):
    req = urllib.request.Request(url, data=body.encode("utf-8"), method=method)
    req.add_header("Content-Type", "application/xml; charset=utf-8")
    req.add_header("Depth", depth)
    req.add_header("Authorization", authorization)
    try:
        with _web.open(req, timeout=30) as r:
            return r.status, r.read().decode("utf-8", "replace"), r.geturl()
    except urllib.error.HTTPError as e:
        if e.code == 401:
            raise RuntimeError("le serveur refuse les identifiants (401)") from None
        return e.code, e.read().decode("utf-8", "replace"), url
    except urllib.error.URLError as e:
        raise RuntimeError(f"serveur injoignable ou refusé par le coffre ({e.reason}) : est-il dans hosts du manifeste ?") from None


def href_of(text, path):
    return ET.fromstring(text).findtext(path, namespaces=NS)


def calendar_home(authorization):
    """La maison des calendriers : donnée dans config.json, ou découverte (principal, puis home-set)."""
    if CONFIG.get("home"):
        return CONFIG["home"]
    server = CONFIG["server"].rstrip("/")
    prop = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>'
    status, text, final = request(server + "/", "PROPFIND", prop, "0", authorization)
    if status != 207:
        raise RuntimeError(f"découverte : HTTP {status}")
    principal = urllib.parse.urljoin(final, href_of(text, ".//d:current-user-principal/d:href") or "")
    prop = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><d:prop><C:calendar-home-set/></d:prop></d:propfind>'
    status, text, final = request(principal, "PROPFIND", prop, "0", authorization)
    if status != 207:
        raise RuntimeError(f"découverte (principal) : HTTP {status}")
    return urllib.parse.urljoin(final, href_of(text, ".//C:calendar-home-set/d:href") or "")


def calendars(authorization):
    home = calendar_home(authorization)
    body = ('<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">'
            "<d:prop><d:displayname/><d:resourcetype/></d:prop></d:propfind>")
    status, text, final = request(home, "PROPFIND", body, "1", authorization)
    if status != 207:
        raise RuntimeError(f"liste des calendriers : HTTP {status}")
    out = []
    for r in ET.fromstring(text).findall("d:response", NS):
        href = r.findtext("d:href", namespaces=NS) or ""
        is_calendar = r.find("d:propstat/d:prop/d:resourcetype/C:calendar", NS) is not None
        if is_calendar and href.rstrip("/") != urllib.parse.urlparse(home).path.rstrip("/"):
            out.append({"nom": r.findtext("d:propstat/d:prop/d:displayname", namespaces=NS) or href, "url": urllib.parse.urljoin(final, href)})
    return out


def unfold(data):
    out = []
    for line in data.replace("\r\n", "\n").split("\n"):
        if line[:1] in (" ", "\t") and out:
            out[-1] += line[1:]
        else:
            out.append(line)
    return out


def ical_datetime(value, params):
    """Valeur DTSTART/DTEND → (datetime local, journée entière ?)."""
    if "VALUE=DATE" in params or len(value) == 8:
        return datetime.strptime(value[:8], "%Y%m%d").astimezone(), True
    if value.endswith("Z"):
        return datetime.strptime(value, "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc).astimezone(), False
    tz = None
    for p in params.split(";"):
        if p.startswith("TZID="):
            try:
                tz = ZoneInfo(p[5:].strip('"'))
            except Exception:
                tz = None
    d = datetime.strptime(value[:15], "%Y%m%dT%H%M%S")
    return (d.replace(tzinfo=tz) if tz else d.astimezone()).astimezone(), False


def vevents(data):
    """Chaque VEVENT ; l'événement d'origine d'une récurrence (RRULE) est écarté : expand en donne les occurrences."""
    events, cur = [], None
    for line in unfold(data):
        if line == "BEGIN:VEVENT":
            cur = {"titre": "", "lieu": "", "rrule": False}
        elif line == "END:VEVENT" and cur is not None:
            if "debut" in cur and not cur["rrule"]:
                cur.setdefault("fin", cur["debut"] + (timedelta(days=1) if cur["journee"] else timedelta(0)))
                events.append(cur)
            cur = None
        elif cur is not None and ":" in line:
            key, value = line.split(":", 1)
            name, _, params = key.partition(";")
            if name == "SUMMARY":
                cur["titre"] = value.replace("\\,", ",").replace("\\;", ";").replace("\\n", " ")
            elif name == "LOCATION":
                cur["lieu"] = value.replace("\\,", ",").replace("\\;", ";").replace("\\n", " ")
            elif name == "RRULE":
                cur["rrule"] = True
            elif name == "DTSTART":
                cur["debut"], cur["journee"] = ical_datetime(value, params)
            elif name == "DTEND":
                cur["fin"], _ = ical_datetime(value, params)
    return events


def events(cal, start, end, authorization):
    s, e = start.strftime("%Y%m%dT000000Z"), end.strftime("%Y%m%dT000000Z")
    body = ('<?xml version="1.0"?><C:calendar-query xmlns:d="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">'
            f'<d:prop><C:calendar-data><C:expand start="{s}" end="{e}"/></C:calendar-data></d:prop>'
            '<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">'
            f'<C:time-range start="{s}" end="{e}"/>'
            "</C:comp-filter></C:comp-filter></C:filter></C:calendar-query>")
    status, text, _ = request(cal["url"], "REPORT", body, "1", authorization)
    if status != 207:
        raise RuntimeError(f"HTTP {status}")
    found = []
    for r in ET.fromstring(text).findall("d:response", NS):
        data = r.findtext("d:propstat/d:prop/C:calendar-data", namespaces=NS)
        if data:
            found.extend(vevents(data))
    lo = datetime.combine(start, datetime.min.time()).astimezone()
    hi = datetime.combine(end, datetime.min.time()).astimezone()
    return [ev for ev in found if ev["fin"] > lo and ev["debut"] < hi]


def tool_agendas(_args):
    return [c["nom"] for c in calendars(auth())]


def tool_evenements(args):
    authorization = auth()
    start = date.fromisoformat(args["depuis"]) if args.get("depuis") else date.today()
    days = max(1, min(int(args.get("jours") or 7), 366))
    cals = calendars(authorization)
    if args.get("calendrier"):
        cals = [c for c in cals if c["nom"] == args["calendrier"]]
        if not cals:
            raise RuntimeError(f"calendrier « {args['calendrier']} » introuvable ; disponibles : {', '.join(c['nom'] for c in calendars(authorization))}")
    out, missing = [], []
    for c in cals:
        try:
            for ev in events(c, start, start + timedelta(days=days), authorization):
                out.append({**ev, "calendrier": c["nom"]})
        except RuntimeError as e:
            missing.append(f"{c['nom']} ({e})")
    out.sort(key=lambda ev: ev["debut"])
    lines = []
    for ev in out:
        d = ev["debut"]
        when = "journée entière" if ev["journee"] else f"{d:%H:%M}–{ev['fin']:%H:%M}"
        lines.append({"jour": f"{JOURS[d.weekday()]} {d:%d/%m}", "quand": when, "titre": ev["titre"] or "(sans titre)", "lieu": ev["lieu"], "calendrier": ev["calendrier"], "debut": d.isoformat(), "fin": ev["fin"].isoformat()})
    return {"du": start.isoformat(), "jours": days, "evenements": lines, **({"indisponibles": missing} if missing else {})}


TOOLS = {
    "agendas": ("Les calendriers du compte.", {"type": "object", "properties": {}}, tool_agendas),
    "evenements": (
        "Les événements des prochains jours, récurrences comprises, triés par date. Un calendrier qui refuse la lecture est listé dans « indisponibles ».",
        {"type": "object", "properties": {
            "jours": {"type": "number", "description": "combien de jours (7 par défaut)"},
            "depuis": {"type": "string", "description": "date de début AAAA-MM-JJ (aujourd'hui par défaut)"},
            "calendrier": {"type": "string", "description": "un seul calendrier, par son nom"},
        }},
        tool_evenements,
    ),
}


def out(message):
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def handle(m):
    if "id" not in m:
        return
    method = m.get("method")
    if method == "initialize":
        return out({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": (m.get("params") or {}).get("protocolVersion", "2025-06-18"), "capabilities": {"tools": {}}, "serverInfo": {"name": "dot-app-agenda", "version": "1.0.0"}}})
    if method == "ping":
        return out({"jsonrpc": "2.0", "id": m["id"], "result": {}})
    if method == "tools/list":
        return out({"jsonrpc": "2.0", "id": m["id"], "result": {"tools": [{"name": n, "description": d, "inputSchema": s} for n, (d, s, _) in TOOLS.items()]}})
    if method == "tools/call":
        params = m.get("params") or {}
        tool = TOOLS.get(params.get("name"))
        if not tool:
            return out({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32602, "message": f"outil inconnu : {params.get('name')}"}})
        try:
            result = tool[2](params.get("arguments") or {})
            return out({"jsonrpc": "2.0", "id": m["id"], "result": {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False, indent=1)}]}})
        except Exception as e:  # une erreur claire au dot, jamais un plantage
            return out({"jsonrpc": "2.0", "id": m["id"], "result": {"isError": True, "content": [{"type": "text", "text": str(e)}]}})
    out({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": f"méthode inconnue : {method}"}})


for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    try:
        handle(json.loads(raw))
    except json.JSONDecodeError:
        continue
