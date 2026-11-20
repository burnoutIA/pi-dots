#!/usr/bin/env bash
# Démarrage du dot : prépare son dossier persistant, écrit la configuration de pi à partir des
# variables de l'utilisateur, puis lance pi dans tmux en reprenant la dernière conversation.
set -euo pipefail
source /opt/dot/log.sh

: "${DOT_HOME:=/dot}"
: "${PI_CODING_AGENT_DIR:=$DOT_HOME/agent}"
AGENT="$PI_CODING_AGENT_DIR"

mkdir -p "$AGENT/extensions" "$DOT_HOME"/{memory,inbox,workspace,browser,logs,apps}
rm -f "$DOT_HOME/channel/stopped"  # posé à l'arrêt, pour le veilleur
dot_log "environment.start"

# Fichiers fournis par le dépôt : remplacés à chaque démarrage (une mise à jour de l'image s'applique).
cp /opt/dot/defaults/APPEND_SYSTEM.md "$AGENT/APPEND_SYSTEM.md"
# Ce que la personne a écrit pour ce dot (prompt: dans son fichier .dot) : son rôle, son ton, ses règles.
if [ -s /opt/dot/config/prompt.md ]; then
  cat >> "$AGENT/APPEND_SYSTEM.md" <<'EOF_PROMPT'

## Qui tu es pour la personne

Ce qui suit, la personne l'a écrit pour toi : ton rôle, ton ton, tes règles. Pour parler et te comporter, il prime sur ce qui précède ; pour ton fonctionnement (secrets, apps, outils, sécurité), ce qui précède s'applique toujours.

EOF_PROMPT
  cat /opt/dot/config/prompt.md >> "$AGENT/APPEND_SYSTEM.md"
fi
cp /opt/dot/defaults/mcp.json "$AGENT/mcp.json"
# Les outils chargés seulement à la demande (réglage fixe, outil budget) : reportés dans mcp.json.
# Un ancien réglage outil par outil d'un serveur MCP (moitié déclaré, moitié à chercher) est remis à plat.
if [ -f "$DOT_HOME/memory/loadout.json" ]; then
  node --input-type=module -e "
    import { readFileSync, writeFileSync } from 'node:fs';
    import { applyToMcp, normalizeLoadout, readLoadout, loadoutFile } from '/opt/dot/extensions/dot/usage.ts';
    const dir = '$DOT_HOME/memory';
    const { loadout, reset } = normalizeLoadout(readLoadout(dir));
    if (reset.length) {
      writeFileSync(loadoutFile(dir), JSON.stringify(loadout, null, 2) + '\\n');
      console.log('serveurs MCP remis entièrement déclarés (réglage outil par outil retiré) : ' + reset.join(', '));
    }
    const base = JSON.parse(readFileSync('/opt/dot/defaults/mcp.json', 'utf8'));
    writeFileSync('$AGENT/mcp.json', JSON.stringify(applyToMcp(base, loadout), null, 2));
  " | while read -r line; do
    echo "$line"
    dot_log "budget.normalize" "\"text\":$(printf '%s' "$line" | jq -Rs .)"
  done || echo "loadout.json ignoré (illisible)"
fi
# Les extensions du dépôt sont chargées par pi en options (-e), sans être copiées : le dossier
# extensions/ du dot (monté depuis son dossier sur la machine) ne contient que les siennes.
DOT_PI_EXTENSIONS=""
for ext in /opt/dot/extensions/*/ /opt/dot-vendor/extensions/*/; do
  name="$(basename "$ext")"
  rm -rf "$AGENT/extensions/$name"   # copie laissée par une version précédente
  DOT_PI_EXTENSIONS="$DOT_PI_EXTENSIONS -e ${ext%/}"
done
export DOT_PI_EXTENSIONS

# Fichiers de mémoire : créés une fois, ensuite ils appartiennent au dot.
for file in MEMORY.md JOURNAL.md; do
  [ -e "$DOT_HOME/memory/$file" ] || cp "/opt/dot/defaults/memory/$file" "$DOT_HOME/memory/$file"
done

# Au démarrage, aucun pi ne tourne encore : un verrou restant date du démarrage précédent.
rm -f "$AGENT/telegram.lock"

# Providers déclarés par l'utilisateur (endpoints compatibles, serveurs locaux…).
if [ -f /opt/dot/config/models.json ]; then
  cp /opt/dot/config/models.json "$AGENT/models.json"
  # Les autres modèles du serveur, pour pouvoir en changer ensuite (le défaut reste DOT_MODEL).
  node /opt/dot/discover-models.mjs "$AGENT/models.json" 2>&1 | while read -r line; do
    echo "$line"
    dot_log "models.discover" "\"text\":$(printf '%s' "$line" | jq -Rs .)"
  done || true
fi

# Réglages de pi : le modèle vient des variables, le reste de ce que pi a déjà écrit est gardé.
node - "$AGENT/settings.json" <<'EOF'
const fs = require("node:fs");
const file = process.argv[2];
let settings = {};
try { settings = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
const env = process.env;
if (env.DOT_PROVIDER) settings.defaultProvider = env.DOT_PROVIDER;
if (env.DOT_MODEL) settings.defaultModel = env.DOT_MODEL;
if (env.DOT_THINKING) settings.defaultThinkingLevel = env.DOT_THINKING;
settings.quietStartup ??= "header";
// pi charge d'office son extension llama.cpp (/llama) : inutile ici, les modèles locaux passent par harn.
const ext = (settings.extensions ??= []);
if (!ext.includes("-builtin:llama.cpp")) ext.push("-builtin:llama.cpp");
fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
EOF

cd "$DOT_HOME/workspace"

# L'interface du dot (DOT_INTERFACE) :
#   - tui (par défaut) : pi dans tmux, on s'y rattache avec `./dot attach` ;
#   - rpc : pi en mode RPC derrière le hub, joignable par le socket state/channel/rpc.sock
#     (`./dot rpc`, ou tout client qui sait piloter `pi --mode rpc`).
# Dans les deux cas, pi reprend sa dernière conversation et il est relancé s'il s'arrête.
if [ "${DOT_INTERFACE:-tui}" = "rpc" ]; then
  node /opt/dot/hub.mjs &
  hub=$!
  stop() {
    dot_log "environment.stop"
    touch "$DOT_HOME/channel/stopped"  # le veilleur le voit tout de suite (sans attendre la fin du signe de vie)
    kill -TERM "$hub" 2>/dev/null || true
    wait "$hub" 2>/dev/null || true
    exit 0
  }
  trap stop TERM INT
  echo "dot démarré en mode RPC ($(date -Is)). Se connecter : ./dot rpc"
  wait "$hub"
  exit 0
fi

tmux new-session -d -s dot -x 200 -y 50 /opt/dot/run-pi.sh

stop() {
  dot_log "environment.stop"
  touch "$DOT_HOME/channel/stopped"
  tmux kill-server 2>/dev/null || true
  exit 0
}
trap stop TERM INT

echo "dot démarré ($(date -Is)). Se rattacher : ./dot attach"
while tmux has-session -t dot 2>/dev/null; do
  sleep 5 &
  wait $!
done
