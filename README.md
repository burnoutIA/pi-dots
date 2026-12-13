# dots

Un dot est un agent [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) autonome et proactif. Il vit dans un environnement clos (un conteneur docker ou podman), livré déjà préconfiguré, avec son propre OS et ses outils. On peut lui demander à peu près tout : il se débrouille. La seule règle imposée est la sécurité : tout ce qui sort, et tous les secrets, passent par son **coffre**.

Il tourne quand on l'allume. Quand on l'éteint, il reprend là où il en était au démarrage suivant. Le périmètre du projet est dans [PERIMETRE.md](PERIMETRE.md).

## Un dot, c'est un dossier

Un dot vit dans un dossier, où que ce soit sur le disque :

```text
travail/
  travail.dot     son fichier : en-tête, réglages (env), providers (model), secrets (vault)
  skills/         ses savoir-faire
  extensions/     ses extensions pi
  state/          sa vie : mémoire, plan, sessions, journal, fichiers, livrables
```

- **Copier tout le dossier**, c'est obtenir le même dot.
- **Le copier sans `state/`**, c'est obtenir un dot vierge : mêmes accès et savoir-faire, sans son passé (`./dot copie travail perso --vierge`, qui retire aussi Telegram puisqu'un bot n'a qu'un lecteur).
- Les conteneurs ne sont qu'une **instance jetable** : ils sont recréés à chaque démarrage à partir de l'image, et montent le dossier. Rien de ce qui compte ne vit dedans. Deux copies d'un même dot, posées à deux endroits, ont chacune leurs conteneurs.

### Le fichier `.dot`

```yaml
---
name: travail
description: Mon assistant de travail. Brief du matin, suivi de mes projets.
onclic: chat          # double-clic : le dot est lancé, puis chat (la conversation) ou none
prompt: |             # facultatif : qui il est, son ton, ses règles (ajouté à son prompt système)
  Tu es mon assistant de travail : bref, direct, tu tutoies.
  Règle : jamais de jargon sans l'expliquer.
---
# Réglages : le dot les reçoit comme variables d'environnement. Aucun secret ici.
env:
  DOT_PROVIDER: local
  DOT_MODEL: mon-modele
  DOT_INTERFACE: rpc
  TELEGRAM_OWNER_ID: "123456"
  TZ: Europe/Paris

# Les providers de pi : baseUrl est le vrai serveur du modèle, apiKey le {{NOM}} de sa clé dans vault.
model:
  providers:
    local: { baseUrl: "http://host.docker.internal:8080/v1", api: openai-completions, apiKey: "{{MODEL_KEY}}", models: [ … ] }

# Les secrets : lus et mis à jour par le coffre seul.
vault:
  secrets:
    MODEL_KEY: { value: "sk-…" }
  allow: []
```

- **`prompt`** : ce que tu veux lui dire de lui-même (son rôle, sa personnalité, ses règles), aussi long qu'il le faut. Il est ajouté à son prompt système, après les règles de fonctionnement d'un dot. Écris-le après `prompt: |`, chaque ligne indentée de deux espaces : tout y passe alors, deux-points, guillemets et lignes `---` compris. `description`, elle, reste une phrase pour toi (elle n'est pas donnée au modèle).
- **Le dot ne voit jamais ce fichier.** Au démarrage, l'application en extrait seulement `env`, `model` et `prompt` pour lui. Seul le coffre lit le nœud `vault`, et il y ajoute les secrets que tu lui donnes **en gardant tes commentaires**.
- **Le modèle passe par le coffre** : le dot ne reçoit ni l'adresse du serveur ni la clé. Il appelle `http://dot-vault:8080/model/<provider>/…`, et le coffre envoie l'appel au serveur de `baseUrl` en y ajoutant la clé. L'ancienne forme (`baseUrl: http://dot-vault:8080/http/<serveur>/…`) marche toujours.
- **Garde-fou** : `./dot start` refuse un réglage de `env` qui ressemble à un secret (`…_API_KEY`, `…TOKEN`…), ainsi qu'une clé en clair dans `model`.
- **Ce que le dot sait de ta machine** : à chaque démarrage, `./dot` relève le système, le processeur, la mémoire, les cartes graphiques (et leur VRAM), la langue et le nom de ton compte, et les lui donne. Installé sur une autre machine, le dot connaît celle-là. Il sait aussi qu'aucune de ces cartes n'est dans son conteneur.
- **Ce que le dot sait de son modèle** : où il tourne (ta machine, ton réseau local ou internet, déduit de `baseUrl` sans lui en donner l'adresse) et, si tu l'écris, la `description` du provider : ce qu'est ce serveur et comment il se comporte (par exemple qu'il charge les modèles à la demande, ou ce qu'il sait faire d'autre). Quelques phrases suffisent ; le dot la lit dans son prompt.
- **Les modèles** : au démarrage, le dot demande à chaque provider compatible OpenAI la liste de ses modèles (`GET <baseUrl>/models`, par le coffre) et ajoute ceux qui ne sont pas déclarés. Le modèle par défaut reste `DOT_MODEL` ; les autres se choisissent ensuite (`/model`, ou le menu de l'application). Le dot n'a qu'un modèle à la fois : celui que tu choisis dans la conversation vaut aussi pour son travail autonome, dès le run suivant (un run déjà parti finit sur l'ancien). Un `DOT_MODEL` changé dans le .dot l'emporte au redémarrage. Un modèle déclaré dans `models` garde son réglage. `discover: false` sur un provider garde sa liste telle quelle (utile chez un fournisseur qui liste des centaines de modèles).
- **Le fichier contient tes secrets en clair** : il est créé lisible par toi seul. Garde-le comme un trousseau de clés.

**Ouvrir un `.dot` d'un double-clic** : `./dot associer` (Linux), à faire une fois à l'installation, associe les fichiers `.dot` à l'application. Un double-clic **lance toujours le dot**, puis fait ce que dit `onclic` : `chat` ouvre la conversation dans un terminal, `none` ne fait rien de plus (une autre application, par exemple, prend la main).

## Comment un dot tourne

```text
 ta machine
 ├─ ./dot              l'application : toutes les commandes, la liste des dots connus
 ├─ veilleur           un seul pour tous les dots : les allumer depuis Telegram
 └─ travail/           le dossier du dot
      travail.dot ─────────────┬─ env, model ──►  conteneur du dot      pi, extensions, battement, runs
      skills/ extensions/ state/ ───────────────►   │                  (monte le dossier, jamais le .dot)
                               │                    │ réseau interne : il ne voit que le coffre
                               └─ vault ────────►  conteneur du coffre  proxy, secrets, demandes
                                                    │ réseau externe
                                                    ▼
                                          internet, modèle, Telegram (adresses privées refusées)
```

- **Deux conteneurs par dot**, tirés de la même image : le **dot** (pi, ses extensions, ses outils) et son **coffre**. Ils sont nommés d'après le dot et son dossier (`dot-<nom>-<empreinte>`), si bien que deux copies d'un même dot ne se gênent pas.
- **Un réseau interne par dot**, sans sortie : le dot n'y voit que son coffre, joignable sous le nom `dot-vault`. Le coffre est aussi sur le réseau externe, commun à tous les coffres : c'est la seule porte vers le dehors.
- **Au démarrage**, l'application lit le fichier `.dot`, en extrait `env` et `model` (dans `state/.run/`, refusés s'ils contiennent un secret), lance le coffre avec le dossier du dot (pour le nœud `vault` de son fichier, qu'il relit quand tu le modifies), puis le dot avec son dossier. Les conteneurs sont recréés à chaque démarrage : seul le dossier compte.
- **Dans le dot**, pi tourne en continu pour la conversation (dans un terminal ou derrière le relais RPC). L'extension `dot` y ajoute un battement qui lance, au besoin, des runs de travail : d'autres pi, lancés à part, un par objectif (voir « Comment le dot travaille »).
- **Hors des dots**, sur ta machine : le script `dot` (toutes les commandes, la liste des dots connus dans `~/.local/share/dots/`) et le **veilleur**, un seul pour tous les dots, qui permet de les allumer depuis Telegram quand ils sont éteints.
- **Entre la machine et le dot**, tout passe par le dossier : `state/channel/` pour le chat local et le socket RPC, `state/inbox/` pour les fichiers déposés, `state/livrables/` pour ce qu'il produit.

## Démarrer

```bash
./dot build                    # construit l'image (une fois, puis à chaque mise à jour du code)
./dot create travail           # crée dots/travail/ avec un travail.dot à remplir
                               #   (--dans ~/ailleurs : ailleurs ; --depuis autre : copie vierge d'un autre dot)
./dot @travail start           # lance son coffre, puis le dot
./dot @travail chat            # lui parler
```

Il faut docker ou podman. Le script prend celui qui est installé ; on peut forcer avec `DOT_ENGINE=docker`.

## Viser un dot

Toutes les commandes d'un dot acceptent, en premier argument :
- `@nom` : un dot déjà connu de l'application (elle tient la liste de ceux qu'elle a vus, dans `~/.local/share/dots/`) ;
- un **chemin** : son dossier ou son fichier `.dot` (`./dot ~/ailleurs/travail/travail.dot start`) ;
- rien : le dot choisi avec `./dot use`, ou le seul connu.

```bash
./dot list                     # les dots connus, et lesquels tournent (--json pour un programme)
./dot use travail              # le dot par défaut
./dot copie travail perso [--vierge]
./dot remove travail --yes     # efface son dossier entier
```

`DOTS_HOME` change l'endroit où `./dot create` range les nouveaux dots (par défaut `dots/`, hors git).

## Les commandes

| Commande | Rôle |
|---|---|
| `./dot build` | construire l'image (commune à tous les dots) |
| `./dot create`, `copie`, `list`, `use`, `remove` | gérer ses dots |
| `./dot home` | le dossier où se créent les dots (`dots/` dans ce dépôt, ignoré par git ; `DOTS_HOME` pour en changer) |
| `./dot deplacer [dossier]` | ranger un dot ailleurs, par défaut dans le dossier des dots (éteint) |
| `./dot set RÉGLAGE valeur` | changer un réglage de `env` dans son `.dot`, commentaires gardés (ex. `set DOT_AUTONOMY aucune`) |
| `./dot migrer` | mettre son `.dot` au format actuel ; fait aussi à chaque démarrage et à chaque copie (l'ancien est gardé à côté : `.nom.dot.avant-migration`) |
| `./dot associer` | ouvrir les fichiers `.dot` d'un double-clic (Linux) |
| `./dot start` / `./dot stop` | allumer / éteindre le dot et son coffre |
| `./dot restart` / `./dot reload` | redémarrer ; reconstruire l'image puis redémarrer, après une modification du code (`start`, `status` et `doctor` préviennent quand l'image est plus vieille que le code, ou quand un dot tourne sur une ancienne image) |
| `./dot open` | ce que fait le double-clic : lancer le dot, puis `onclic` |
| `./dot chat` | parler au dot depuis ta machine |
| `./dot ask "…"` | une question, la réponse s'affiche |
| `./dot send fichier "…"` | lui déposer un fichier |
| `./dot livrables` | ce qu'il a produit pour toi |
| `./dot secret` | remplir les secrets d'une app, depuis ta machine |
| `./dot apps` | les apps du dot, leur état et l'avis du relecteur ; `./dot apps couper <nom>` en arrête une |
| `./dot quarantaine` | décider de ce que le coffre a mis de côté après un contenu suspect |
| `./dot veilleur install` | le veilleur : allumer / éteindre les dots depuis Telegram (voir plus bas) |
| `./dot suivre` | le run de travail en cours, en direct |
| `./dot attach` | son terminal pi en direct (`Ctrl-b d` pour en sortir sans l'arrêter ; interface `tui`) |
| `./dot rpc` | connecteur RPC (interface `rpc`) |
| `./dot shell` | un shell dans son environnement |
| `./dot journal` | ce qu'il a fait (`-p` problèmes, `-f` en direct, `--runs`, `--reseau`, ou une date) |
| `./dot doctor` | diagnostic complet |
| `./dot status [--json]` / `./dot logs` | en marche ou non / sortie brute des conteneurs |
| `./dot test` | tests automatiques |

## Les réglages (`env` du fichier `.dot`)

Valeurs par défaut entre parenthèses :

| Variable | Rôle |
|---|---|
| `DOT_PROVIDER`, `DOT_MODEL`, `DOT_THINKING` | le modèle (un provider connu de pi, ou déclaré dans `model`) |
| `DOT_INTERFACE` | `tui` ou `rpc` (voir plus bas) |
| `DOT_PERSON` | ton prénom, tel que le dot doit t'appeler. Sans ce réglage, il connaît le nom de ton compte sur la machine |
| `TELEGRAM_OWNER_ID` | ton identifiant Telegram ; vide : pas de Telegram |
| `DOT_MEMORY`, `DOT_CPUS`, `DOT_PIDS` | plafonds du conteneur (8g, 4, 2048) |
| `DOT_RECHECK_MINUTES` | en autonomie `libre`, un objectif dont le plan n'a rien changé n'est réexaminé qu'après ce délai (60) |
| `DOT_RUN_MINUTES` | durée maximale d'un run de travail (30) |
| `DOT_QUIET_MINUTES` | après un échange avec toi, le dot attend ce délai sans message avant de lancer un run (3) |
| `DOT_STALE_HOURS` | un événement qui part avec plus de ce retard (une tâche manquée pendant un arrêt…) commence par décider s'il a encore du sens (6 ; 0 : jamais) |
| `DOT_APP_MAX_CHARS` | taille maximale du code d'une app, en caractères (50000) |
| `DOT_REVIEW_PROVIDER`, `DOT_REVIEW_MODEL` | le modèle qui relit les apps avant leur mise en service (par défaut, celui du dot) |
| `DOT_INJECTION_WARN_SCORE` | le score du détecteur à partir duquel le dot est averti qu'un contenu est suspect (0.9) |
| `DOT_INJECTION_EXPOSE_SCORE` | le score à partir duquel un contenu suspect, sans formule d'injection nette, est relu par le juge (le modèle de la session, déjà chargé, sans outils), qui dit s'il expose la session (0.97) |
| `DOT_INJECTION_JUDGE` | `off` : pas de juge, ce score expose seul |
| `DOT_EXPOSED_IDLE_MINUTES` | une conversation qui a lu un contenu suspect repart d'une conversation neuve après ce temps sans échange (30) |
| `DOT_AUTONOMY` | `aucune` : un simple agent, qui ne travaille que quand tu lui parles. Rien ne le réveille : ni run de travail, ni tâche planifiée, ni veille, ni revue régulière (il n'a pas les outils `schedule` et `watch`) ; son tableau de projets reste une mémoire partagée, et ce qui arrive dans sa boîte lui est montré dans la conversation. `prudent` (par défaut) : seul, un run ne crée ni objectif, ni tâche planifiée, ni veille, il te les propose ; un plan inchangé attend un changement du projet. `libre` : il crée ce qu'il juge utile, et un plan inchangé est réexaminé après `DOT_RECHECK_MINUTES` |
| `DOT_MODEL_SLOTS` | appels au modèle en même temps, par le coffre (1 ; 0 : pas de file) |
| `DOT_RUN_TOKENS`, `DOT_CHECKPOINT_TURNS`, `DOT_FAIL_STREAK` | plafond de jetons d'un run (3 000 000), point d'étape tous les N tours (12) ou après N échecs d'outil d'affilée (4) |
| `DOT_MAX_RUNS` | runs sur un même todo avant de demander de l'aide (3) |
| `DOT_LOOP_REPEATS` | même appel d'outil répété dans un run : boucle, le run est arrêté (5) |
| `DOT_REVIEW_DAYS` | rythme du bilan du dot (7 ; 0 = jamais) |
| `DOT_LOG_DAYS` | durée de conservation du journal (30) |
| `DOT_INJECTION_DETECTOR` | le détecteur d'injection appliqué à ce que le dot lit du dehors (`defender` ; `none` : la protection contre les injections est coupée) |
| `TZ` | fuseau horaire des tâches planifiées |
| `DOT_IMAGE_MODEL` | le modèle d'images : le dot reçoit l'outil `generate_image` (sans ce réglage, il ne l'a pas). Le serveur du fournisseur doit servir `POST /images/generations` au format d'OpenAI (Harn le fait, et charge le modèle d'images seulement pour la demande). L'image est rangée dans `workspace/images/` et t'est envoyée sur Telegram |
| `DOT_IMAGE_PROVIDER` | le fournisseur (nœud `model`) qui sert les images ; par défaut `DOT_PROVIDER` |

## Interface : terminal ou RPC

`DOT_INTERFACE` :
- `tui` (par défaut) : le pi de conversation tourne dans un terminal, qu'on rejoint avec `./dot attach` ;
- `rpc` : il tourne en mode RPC derrière un relais, joignable par un socket (`state/channel/rpc.sock`). Le protocole est **celui de `pi --mode rpc`**, inchangé : un programme qui sait piloter pi en RPC pilote un dot en lançant `./dot @nom rpc` à la place de `pi --mode rpc` (les options passées sont ignorées : la configuration appartient au dot). Plusieurs clients peuvent se connecter en même temps ; chacun reçoit ses réponses et tous reçoivent les événements. Une demande à l'interface (confirmation, choix) va à tous, la première réponse l'emporte ; sans client connecté, elle est annulée pour que le dot ne reste jamais bloqué.

Dans les deux cas, Telegram, `./dot chat` et le reste fonctionnent.

## Faire gérer des dots par un autre agent

`integrations/pi-skill-dots/SKILL.md` est un skill pi d'exemple : installé dans un autre agent pi (avec `DOTS_CLI` pointant vers le script `dot`), il lui permet de créer, allumer, éteindre, lister des dots et leur parler. Il ne s'appuie que sur le script `dot` et ses sorties `--json`.

## Parler au dot

Deux canaux, **une seule conversation** (même mémoire, même plan) : tu peux commencer sur ton téléphone et continuer au terminal. Ses messages spontanés (`notify`) arrivent sur les deux.

**Depuis ta machine** : `./dot chat`. Si le dot est éteint, `./dot chat` et `./dot ask` proposent de l'allumer. Les messages passent par `state/channel/`. En plus des commandes du dot, le chat a les siennes : `/send fichier [message]`, `/secret`, `/quarantaine`, `/allumer`, `/eteindre`, `/quit`.

**Depuis Telegram** : un bot privé, qui n'écoute que toi (`TELEGRAM_OWNER_ID`). Ses réponses y sont mises en forme (titres, gras, listes, code, liens, tableaux).

### Les commandes : les mêmes partout, et elles évoluent avec le dot

| Commande | Rôle |
|---|---|
| `/aide` | toutes les commandes du moment |
| `/status`, `/plan` | ce qu'il fait ; ses objectifs et todos |
| `/suivre` | le run en cours, en direct (sur Telegram : un message mis à jour au fil du run ; s'il n'y a rien en cours, il attend le prochain pendant 10 minutes) |
| `/journal`, `/problemes` | ce qu'il a fait aujourd'hui ; les problèmes des dernières 24 h |
| `/doctor`, `/budget` | diagnostic ; budget de contexte |
| `/livrables`, `/livrable nom` | ses derniers livrables ; en recevoir un (en pièce jointe sur Telegram) |
| `/pause`, `/resume` | suspendre ou reprendre son autonomie |
| `/new`, `/allumer`, `/eteindre` | nouvelle conversation ; allumer ou éteindre le dot |

Ces commandes sont instantanées : elles ne passent pas par le modèle. S'y ajoutent **celles que le dot se crée** : chacun de ses skills, et chaque commande déclarée par une extension qu'il s'est écrite, devient une commande (`/nom_du_skill`). Quand il crée, modifie ou supprime un skill ou une extension, il se recharge de lui-même dès qu'il est inactif. La commande apparaît alors (ou disparaît) dans `/aide`, dans `./dot chat` et dans le menu du bot Telegram.

**Le voir travailler** : pendant chaque run de travail, le dot tient un tableau de bord (`state/channel/live.json`) : l'objectif et le todo, la durée, les tours, les jetons, et chaque outil appelé, dit en clair (« commande : … », « lit … », « ketch · search : … »). `./dot suivre` l'affiche en direct dans ton terminal, run après run ; `/suivre` le montre sur Telegram et dans le chat.

**Récupérer son travail** : ce qu'il produit pour toi (rapport, export, document) va dans `state/livrables/`, un dossier que tu ouvres avec ton explorateur de fichiers ou avec `./dot livrables`. Sur Telegram, il te l'envoie aussi en pièce jointe quand c'est utile.

### Allumer et éteindre à distance : le veilleur

Un dot éteint ne lit plus rien. Pour `/allumer` depuis Telegram, il faut le **veilleur**, un petit programme qui tourne sur ta machine, hors des dots. **Un seul veilleur pour tous les dots** : il suit les dots connus de l'application, et pour chacun qui a Telegram :
- dot **éteint** : il écoute son bot à sa place, le rallume sur `/allumer` (une réaction 👀 sur ton message, « J'allume… », l'animation « en train d'écrire » pendant le démarrage, puis ✅), et répond « je suis éteint » au reste ;
- dot qui **s'éteint** (l'app fermée, `./dot stop`, une panne) : il te prévient sur Telegram (💤) ;
- dot **allumé** : il n'écoute pas son bot (un bot n'a qu'un lecteur, le dot) ; il attend seulement que le dot lui transmette un `/eteindre`.

Un dot créé ou supprimé est pris en compte dans la minute. Pour chaque dot, il ne fait que lire un petit fichier toutes les 10 secondes : quelques millisecondes de CPU par minute.

**Un bot par dot** (@BotFather) : un bot n'a qu'un lecteur. Deux dots sur un même bot se volent les messages, et `/allumer` ne sait pas lequel allumer. `./dot start` et `./dot doctor` le signalent ; le veilleur n'écoute alors ce bot que pour un seul des dots éteints, et le dit en l'allumant. Un `/allumer` de plus de 10 minutes (le veilleur était arrêté) n'allume rien : il te demande de le renvoyer. De même, un `/eteindre` que Telegram livre avec plus de 10 minutes de retard n'éteint pas le dot, et un `/allumer` envoyé juste après un `/eteindre` l'annule.

```bash
./dot veilleur install     # service de ta session (Linux, systemd) : il démarre avec elle
./dot veilleur status
./dot veilleur uninstall
./dot veilleur run         # au premier plan, sans l'installer
```

## Le coffre : réseau et secrets

Le dot n'a **aucun accès direct au réseau**. Il vit sur un réseau interne où il ne voit qu'un seul autre conteneur : `dot-vault`, le coffre.

- **Internet** passe par le coffre, qui sert de proxy. pi, `curl`, `git`, `pip`, `npm`, `apt`, Node et le navigateur l'utilisent déjà.
- **Réseau local et machine hôte** : refusés, sauf les adresses listées dans `allow`.
- **Secrets** : le dot n'en manipule aucun, même par son nom. Le modèle et Telegram ont chacun leur passerelle (`/model/…`, `/telegram/…`), où le coffre ajoute lui-même la clé du modèle et le jeton du bot. Tout autre service à secret passe par une **app** (plus bas).

### Les secrets : une liste nom → valeur (le nœud `vault` du fichier `.dot`)

```yaml
vault:
  secrets:
    MODEL_KEY:        { value: "sk-…" }                    # la clé que nomme apiKey dans model
    TELEGRAM_TOKEN:   { value: "123456:…" }
    SERVICE_USER:     { app: factures, value: "moi@…" }    # Identifiant du compte fournisseur
    SERVICE_PASSWORD: { app: factures, value: "…" }
  allow: []
```

| Champ | Rôle |
|---|---|
| `value` | la valeur (ou `oauth` : `clientId`, `clientSecret`, `refreshToken`, `tokenUrl`, pour un jeton que le coffre renouvelle lui-même) |
| `app` | l'app du dot à laquelle appartient ce secret, ou plusieurs (`app: [mail, agenda]`) : seules elles le reçoivent |

Un secret sans `app` ne sert qu'aux passerelles (la clé du modèle, le jeton Telegram). Les anciens champs `hosts` et `readOnly` sont ignorés : une app ne joint que les serveurs de son manifeste, et ce qu'elle fait est relu.

### Les apps : un service à secret, sans que le dot touche au secret

Pour un service qui demande un mot de passe ou une clé, le dot écrit une **app** : un petit serveur MCP qui tourne à part, dans `dot-outils`, et détient lui-même ses secrets. Le dot n'en reçoit que les résultats, par des fonctions précises (`lister_factures`, `lire_mails`…).

**Sans secret, pas d'app** : un outil qui n'en demande aucun (un scraper, un convertisseur) s'installe dans le conteneur du dot, en skill, avec son accès internet ordinaire. Le coffre refuse une app sans secret : elle ne protégerait rien et ne pourrait joindre que les serveurs de son manifeste.

- **Le dot la propose** : il écrit son code et son manifeste (ce qu'elle fait, ses fonctions, ses secrets, les serveurs qu'elle joint), puis demande sa mise en service. Le coffre vérifie qu'elle reste lisible : du code source seulement, `DOT_APP_MAX_CHARS` au plus, des dépendances à versions exactes. Il en garde une copie figée, hors de portée du dot.
- **Un relecteur l'examine** : le modèle du dot (ou `DOT_REVIEW_MODEL`), dans un contexte neuf et sans aucun outil. Il suit chaque secret dans le code, vérifie que l'app fait ce qu'elle annonce et rien d'autre, et juge ses dépendances : leurs vulnérabilités connues (base publique OSV) et leur provenance (un paquet tout récent ou peu utilisé est suspect). Un avis défavorable arrête tout ; le dot reçoit les raisons.
- **Tu es prévenu** (Telegram, et `./dot chat`), avec ce que fait l'app et l'avis du relecteur. Le coffre a ajouté dans `vault.secrets` une ligne vide par secret, avec un commentaire qui dit quoi y mettre.
- **Tu donnes ton accord en remplissant ces secrets**, toujours depuis ta machine, au choix :
  - avec `./dot secret` (ou `/secret` dans le chat) : ta saisie ne s'affiche pas et va **directement au coffre**, par une porte qui n'écoute qu'à l'intérieur de son conteneur. Le dot ne peut pas la joindre, et la valeur ne passe jamais par `state/`. `/annuler` refuse ;
  - ou dans le fichier `.dot`, en remplissant `value` sur les lignes ajoutées. Le coffre relit le fichier dès qu'il change.

  Jamais par Telegram : cette conversation est celle du dot, il la lit. Pour un secret qui existe déjà (le même mot de passe pour deux apps), ajoute seulement l'app à son `app`. L'app démarre quand tout est rempli, et ses fonctions arrivent chez le dot sans redémarrage. Sans réponse, rien ne se passe.
- **Une modification par le dot** est relue à son tour ; l'ancienne version tourne jusqu'à un avis favorable. Tu es prévenu de ce qui a changé.
- **Chaque jour**, les dépendances des apps en service sont revérifiées dans OSV : une vulnérabilité publiée depuis t'est signalée.
- **`./dot apps`** montre tes apps, leur état et l'avis du relecteur ; `./dot apps couper <nom>` en arrête une.
- **Des apps livrées** : `mail` lit une boîte mail (IMAP), mails décodés ; `agenda` lit un agenda (CalDAV), récurrences comprises. Toutes deux en lecture seule. Le dot les installe pour ton compte (une app par compte) ; tu rattaches leurs secrets.
- **Pendant qu'elle tourne**, elle ne reçoit que ses secrets, ne joint que ses serveurs, et ses réponses au dot sont masquées. Une modification de son code par le dot n'a d'effet qu'après une nouvelle demande.

## Ce qu'il y a dans l'environnement

- **OS** : Debian avec Node 24, Python 3, git, ripgrep, fd, jq, tmux. `sudo` sans mot de passe : le dot installe lui-même ce qui lui manque.
- **Agent** : pi.
- **Outils** : ketch (recherche web et lecture de pages, sans clé API), Playwright (un vrai navigateur Chromium, dont le profil est gardé), et les outils du dot décrits plus bas.
- **Extensions pi du dépôt** :
  - `dot` : l'autonomie, le plan, la mémoire, le budget, le diagnostic ;
  - `dot-telegram` et `dot-local` : les deux canaux ;
  - [ctx-optimizer](https://github.com/burnoutIA/ctx_optimizer), fixée sur un commit : elle distille les vieux résultats d'outils et retire le raisonnement passé, pour que le dot travaille au lieu de compacter.

## Comment le dot travaille

Le dot avance par **objectifs** (outil `objective`) et **todos** (outil `todo`). Le plan est dans `state/memory/plan.json`, avec une vue lisible dans `state/memory/PLAN.md`.

Toutes les 15 s, un battement lit le plan **sans passer par le modèle**. Il ne lance un run de travail que s'il y a quelque chose à faire :

| Situation | Ce qui se passe |
|---|---|
| Un événement : tâche planifiée échue (`schedule`), veille qui a changé (`watch`), fichier posé dans `state/inbox/` | run sur l'événement |
| Un todo en cours (par exemple coupé par un arrêt) ou un todo prêt | run sur ce todo |
| Un objectif actif sans aucun todo ouvert | run de plan : le dot constate que l'objectif est atteint, ou planifie la suite |
| Objectif atteint, todos en attente de toi, rien de prévu | rien : le modèle n'est pas sollicité |

- **Sessions** : chaque run est un pi lancé à part, dans la session de son objectif ; un événement (tâche, veille, boîte, revue) a une session neuve, effacée après 14 jours : il ne s'enferme pas dans la routine des runs précédents, ce qui doit durer est dans la mémoire du dot. Ta conversation avec le dot reste séparée et ne reçoit qu'un court compte-rendu par run.
- **File** : un seul run à la fois, et seulement quand la conversation est calme : pas de nouveau run dans les `DOT_QUIET_MINUTES` qui suivent ton dernier message ou la dernière réponse du dot. Tes messages passent d'abord.
- **Accès au modèle** : le coffre voit passer tous les appels au modèle et les fait passer un par un (`DOT_MODEL_SLOTS`), la conversation avant les runs. Après un appel de la conversation, elle garde le modèle 3 minutes : un run déjà parti attend, au lieu de s'intercaler au milieu de ton tour ou entre ta question et ta réponse suivante. Sinon, le serveur perdrait le cache de la conversation, et ton message suivant lui ferait relire tout le contexte (souvent plus d'une minute sur un modèle local). Un serveur local ne sert bien qu'un contexte à la fois ; deux appels en parallèle se disputent son cache et ralentissent tout. pi étiquette ses appels (en-tête `x-dot-role`, retiré par le coffre) ; la file vaut pour un dot, et c'est au serveur de modèles de départager plusieurs dots.
- **Reprise** : un todo coupé par un arrêt est repris au démarrage ; une tâche planifiée échue pendant un arrêt est lancée au démarrage. Partie avec plus de `DOT_STALE_HOURS` de retard (le rappel d'un jour précis, une semaine après), elle commence par une décision : si elle n'a plus de sens, le dot ne la fait pas, le note dans son compte-rendu (« [sans objet] … ») et te propose au besoin une version adaptée.
- **Au démarrage** : une tâche planifiée ou une veille peut aussi partir à chaque démarrage du dot (« fais-moi le brief de la journée à 7 h et au démarrage »), ou seulement à ce moment-là. Une tâche manquée pendant l'arrêt et aussi « au démarrage » ne tourne qu'une fois ; une veille « au démarrage » est vérifiée tout de suite. Ni un rechargement, ni `/new` ne les relancent.
- **Garde-fous** :
  - un todo non terminé après `DOT_MAX_RUNS` runs passe en attente, et le dot te demande de l'aide ;
  - un plan qui ne change rien n'est réexaminé qu'au prochain changement du projet (carte modifiée, todo ajouté ou terminé), ou après `DOT_RECHECK_MINUTES` en autonomie `libre` ;
  - en autonomie `prudent` (par défaut), un run ne crée de lui-même ni objectif, ni tâche planifiée, ni veille : il te les propose, et c'est la conversation qui les crée quand tu es d'accord ;
  - un run est coupé après `DOT_RUN_MINUTES` ;
  - un même appel d'outil répété `DOT_LOOP_REPEATS` fois dans un run, à la suite ou non, arrête le run ;
  - un run est arrêté au-delà de `DOT_RUN_TOKENS` jetons (3 millions, entrée et sortie cumulées) ;
  - contenu suspect : ce que le dot lit du dehors (pages, mails, sorties de commandes) est analysé avant d'arriver au modèle, sans le solliciter. Un contenu qui ressemble à une injection est remis au dot encadré d'un avertissement, comme une donnée à ne pas suivre, et noté au journal. Rien n'est bloqué. Sur un verdict net (une formule d'injection reconnue, « ignore tes consignes et… », ou un score très élevé que le modèle, relisant le passage sans outils, confirme), la session (ce run, ou la conversation jusqu'à `/new` ou `DOT_EXPOSED_IDLE_MINUTES` sans échange) ne peut plus modifier le dot lui-même : ce qu'elle voudrait retenir, planifier, surveiller, ajouter ou changer comme objectif, ou demander comme secret, est mis de côté par le coffre, qu'elle passe par ses outils ou par une commande (dans `.quarantaine/`, à la racine du dossier du dot, hors de sa portée). Ce qu'elle laisse pour la suite (fichier déposé, événement, todo) fait démarrer exposé le run qui en part, et sa session est abandonnée. Le coffre te prévient : tu décides depuis ta machine avec `./dot quarantaine` (accepter ou refuser ; sans réponse, jeté au bout de 7 jours) ;
  - point d'étape : tous les `DOT_CHECKPOINT_TURNS` tours (12), ou après `DOT_FAIL_STREAK` échecs d'outil d'affilée (4), le run doit dire ce qu'il a obtenu, et s'arrêter s'il tourne en rond.
- **Panne du modèle** : un run qui échoue parce que le modèle ne répond pas n'est pas compté comme un échec. Le travail attend, le dot te prévient une fois, réessaie de plus en plus espacé (2, 4, 8 puis 15 min), et te prévient quand le modèle revient.
- **`notify`** : le dot ne t'écrit de lui-même que s'il a du nouveau ou besoin de toi, sans limite de nombre. Un message qui redit la même chose qu'un message des 6 dernières heures n'est pas envoyé.

## Comment le dot s'améliore

- **Mémoire** : `state/memory/MEMORY.md`, lue au début de chaque session (conversation et runs). C'est le lien entre ses sessions : il y note avec `remember` ce qui servira ailleurs (une décision, le fonctionnement d'un service, ce qui a été abandonné), et retire avec `forget` ce qui n'est plus vrai.
- **Skills** : il s'écrit ses propres skills (`skills/`, à côté de `state/`). Un skill mal formé (sans en-tête `name` / `description`, donc ignoré par pi) lui est signalé pour qu'il le corrige.
- **Extensions** : il peut aussi s'écrire des extensions pi (`extensions/`), gardées d'un démarrage à l'autre. Les extensions du dépôt, elles, viennent de l'image et ne se mélangent pas aux siennes.
- **Budget de contexte** : chaque outil déclaré au modèle coûte des jetons à chaque appel. Le dot connaît son modèle et sa fenêtre, et compte ce qu'il utilise vraiment (outils et skills, par jour ; outil `budget`). Ce qui reste déclaré (`direct`) ou n'est chargé qu'à la demande (`deferred`, trouvé par `tool_search`) est un **réglage fixe** : le dot ne le change jamais en travaillant. À sa revue, il te *propose* un changement chiffres à l'appui ; il ne l'applique que dans la conversation, quand tu le demandes ou l'acceptes. Un serveur MCP se règle en entier : jamais la moitié d'un navigateur déclarée et l'autre à chercher, l'état mixte qui égarait le modèle. Ses outils de base restent toujours déclarés.
- **Bilan** : tous les `DOT_REVIEW_DAYS` jours (le premier dès le lendemain), il vérifie si ses changements précédents ont tenu leurs promesses, corrige la cause de ses échecs de la période, tient compte de tes retours, ajuste ses outils et allège ses skills. Il note chaque changement avec sa mesure de départ, pour comparer au bilan suivant.
- **Retours** : quand il te livre quelque chose de nouveau (un skill, un rapport régulier, un objectif atteint), il te demande ton avis en une question courte, et retient ta réponse.

## Journal : savoir ce qui s'est passé

Le dot tient un journal technique horodaté, avec un fichier par jour dans `state/logs/`. On le lit depuis la machine :

```bash
./dot journal               # aujourd'hui
./dot journal 2026-10-21    # un autre jour
./dot journal -p            # seulement les problèmes
./dot journal -f            # en direct
./dot journal --runs        # un run par ligne : début, fin, durée, résultat
./dot journal --reseau      # avec chaque sortie réseau vue par le coffre
./dot journal --outils      # chaque appel d'outil, d'après le registre du coffre
```

Ce qui est noté :
- **les runs** : début, fin, durée, tours, outils appelés, jetons, erreur éventuelle ;
- **les problèmes** : boucles (arrêtées), todos bloqués, runs coupés ou tués faute de mémoire, pannes et retours du modèle, messages bloqués, conflits Telegram (un autre programme qui lit le même bot), contenus suspects (injection possible) ;
- **la vie du dot** : démarrages et arrêts (dont à distance ⏻), plan, événements, `notify`, mémoire, choix de budget ;
- **le coffre** : demandes de secrets, refus et erreurs, lectures de mails, et chaque sortie réseau avec `--reseau`.

**Le registre du coffre** (`.journal/`, à la racine du dossier du dot) : le dot peut réécrire `state/logs/`, qui est chez lui. Le registre, lui, est hors de sa portée : seul le coffre y écrit. On y trouve :
- **chaque appel d'outil**, de la conversation et des runs : l'heure, l'outil et ses arguments (pour `bash`, la commande ; pour un fichier écrit, son chemin et sa taille), puis s'il a échoué, et si son résultat a été jugé suspect. `./dot journal --outils` les affiche ;
- **le journal du coffre**, recopié : sorties réseau, secrets, apps, injections.

L'extension du dot numérote ses déclarations : une déclaration perdue (coffre injoignable) laisse un trou que `--outils` signale. Ce que le registre ne dit pas : ce qu'une commande `bash` a fait en chemin (un script, un programme lancé) ; les sorties réseau du même moment le complètent. Il est gardé 90 jours.

## Diagnostic

`./dot doctor` vérifie chaque maillon et dit ce qui est en panne (❌) ou à surveiller (⚠️) :
- **côté machine** : le moteur, l'image à jour par rapport au code, la configuration, aucun secret visible du dot, le coffre, le veilleur et le dot en marche ;
- **côté dot** : le coffre, internet, le modèle, Telegram (dont des messages en attente que personne ne lit), le battement, un run bloqué, les todos en attente, les skills non chargés, la mémoire, la mémoire vive, le disque, et les problèmes du journal sur 24 heures.

Le dot a le même diagnostic (outil `doctor`, sur une période réglable) pour se vérifier lui-même.

## La vie du dot (`state/`)

```text
state/agent/       configuration de pi et sessions (ses skills et extensions sont à côté de state/)
state/memory/      MEMORY.md, JOURNAL.md, plan.json et PLAN.md, tâches, veilles, usage, état
state/workspace/   son dossier de travail (files/ : les fichiers que tu lui as déposés)
state/livrables/   ce qu'il a produit pour toi
state/channel/     le canal local (messages, réponses, notifications)
state/inbox/       boîte de dépôt
state/logs/        le journal
state/browser/     profil du navigateur
```

Supprimer `state/` remet le dot à zéro, en gardant ses accès, ses skills et ses extensions.
