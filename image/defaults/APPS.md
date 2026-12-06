# Écrire une app

Une app te donne des fonctions précises sur un service qui demande un secret (`lister_factures(mois)`, `lire_mails(dossier)`). Elle tourne hors de ta portée, dans `dot-outils`, et détient elle-même ses secrets : tu reçois ses résultats, jamais ce qui a servi à les obtenir.

**Sans secret, pas d'app** : un outil qui n'en demande aucun s'installe chez toi, en skill (ses dépendances dans `/dot/workspace`). Le coffre refuse une app sans secret : elle ne protégerait rien et ne pourrait joindre que les serveurs de son manifeste.

## Le dossier

`/dot/apps/<nom>/` (minuscules, chiffres, tirets), avec :

- son code, **en sources seulement** : pas de binaire, pas de `node_modules/` ni de `.venv/` ;
- au plus 50 000 caractères de code (réglage `DOT_APP_MAX_CHARS`, fichiers de verrouillage non comptés). Au-delà, découpe : une app par service ;
- ses dépendances **figées** : `package.json` à versions exactes avec `package-lock.json` (sans script d'installation), ou `requirements.txt` en `paquet==1.2.3`, dépendances indirectes comprises (elles sont installées sans résolution) ;
- son manifeste, `app.yaml` :

```yaml
name: factures
description: Lire les factures de mon compte fournisseur.
functions:
  lister_factures: Les factures d'un mois (date, montant, numéro).
secrets:
  FACTURES_USER: Identifiant du compte fournisseur
  FACTURES_PASSWORD: Mot de passe du compte fournisseur
hosts: [ "espace-client.example.com:443" ]
run: [ "node", "server.js" ]
```

Node et Python sont pris en charge.

## Le code

- C'est un **serveur MCP en stdio** : une requête JSON-RPC par ligne sur l'entrée, une réponse par ligne sur la sortie (le SDK MCP officiel le fait). Ses outils portent les noms de `functions`. N'écris rien d'autre sur la sortie ; tes traces vont sur la sortie d'erreur.
- **Un secret se demande à la porte**, au moment où il sert : `GET $DOT_SECRETS_URL/<NOM>` avec l'en-tête `Authorization: Bearer $DOT_APP_TOKEN`. Seuls ceux du manifeste sont donnés. Ils ne sont jamais dans l'environnement ni dans un fichier, et ne doivent jamais revenir dans une réponse.
- **Le réseau** : l'app sort par le proxy déjà réglé (`HTTPS_PROXY`, avec son identité), vers les seuls serveurs de `hosts`. En Node, utilise `fetch` : il passe par le proxy tout seul (pas les modules `http`/`https`, qui l'ignorent). En Python, `urllib.request` aussi (voir l'app livrée `agenda`). Pour un protocole qui n'est pas du web (IMAP…), un tunnel `CONNECT` par ce proxy, comme l'app livrée `mail` (`imap.mjs`).
- Une réponse contient le résultat utile, rien de plus.

## Les apps livrées

Des apps toutes prêtes sont dans `/opt/dot/apps/`. Pour t'en servir, copie-la dans `/dot/apps/<nom>/` et règle-la, puis demande sa mise en service comme une autre :

- **`mail`** : lire une boîte mail (IMAP), en lecture seule (`dossiers`, `chercher`, `lire`, mails décodés). Une app par boîte, par exemple `/dot/apps/mail-perso/`. Dans `config.json` : `server` (le serveur IMAP chiffré, `imap.example.com:993`), et les **noms** des deux secrets (`user`, `password`). Dans `app.yaml` : `name` (le nom du dossier), `hosts` (le même serveur), et `secrets` (les mêmes noms, chacun avec ce qu'il faut y mettre). Ne change pas son code.
- **`agenda`** : lire un agenda (CalDAV), en lecture seule (`agendas`, `evenements`, récurrences comprises). Dans `config.json` : `server` (l'adresse CalDAV du fournisseur, `https://caldav.example.com`, d'où la maison des calendriers est découverte) ou directement `home` (l'adresse de la maison des calendriers, si tu la connais), et les **noms** des deux secrets. Dans `app.yaml` : `name`, `hosts` (le ou les serveurs, `*.example.com:443` si le fournisseur répartit ses comptes sur plusieurs serveurs) et `secrets`. Ne change pas son code.

Pour relire ton app (ou une app livrée), utilise de préférence l'outil `read` : il sait que ces fichiers viennent de toi, et ne les fait pas analyser par le filtre d'injections.

## La mise en service

`POST http://dot-vault:8080/_vault/app {"name": "<nom>"}`. Le coffre vérifie le cadre et répond tout de suite : la raison d'un refus, ou `relecture`. Un relecteur examine alors l'app (sécurité, secrets, dépendances) ; son avis arrive dans ta boîte. Défavorable : corrige selon ses raisons, puis redemande. Favorable : la personne est prévenue, remplit les secrets sur sa machine, et l'app démarre. Ses fonctions arrivent alors comme tes outils (`mcp__app-<nom>__<fonction>`). Entre-temps, mets le travail qui en dépend en attente.

`GET http://dot-vault:8080/_vault/apps` : tes apps et leur état (`relecture`, `refusée`, `secrets` : en attente de la personne, `active`). Une modification du code n'a d'effet qu'après une nouvelle demande, relue à son tour ; l'ancienne version tourne jusque-là.
