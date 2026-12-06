# CLAUDE.md : repères pour la prochaine session

Appli web de flashcards pour la prépa TSI (https://sneaqix.github.io/flashcards/). Le README détaille chaque fonction.

## Architecture générale
- JavaScript vanilla en modules ES, **sans build ni dépendance** ; une seule page (`index.html`), une `<section class="view">` par vue.
- Publié par GitHub Pages depuis `main`. **Avant chaque publication : `python tools/bump_version.py`** (numéro `?v=`
  sur `app.js`, les CSS et tous les imports entre modules ; un nouveau module doit importer avec `?v=…`).
- Supabase appelé directement (pas de supabase-js) : `js/supa.js` (`SupaStore` : `rest`, `rpc`, `putObject`, `watchRows`…).
  Les cartes, la progression et le calendrier sont des documents JSON dans la table `docs` ; les Astuces ont de vraies tables.
- Serveur « Dell » (systemd, `~/.config/flashcards-worker/.env`, chmod 600) : `flashcards-pdf` (import PDF, notifications de
  réglages, Skolengo), `flashcards-notify` (rappels), `flashcards-skolengo`, `flashcards-assistant`.
- `js/store.js` est aussi importé par le serveur Node (`tools/reminders.mjs`) : pas de DOM dedans.

## Onglet Astuces (`js/astuces*.js`, `js/symbar.js`)
- Réservé aux comptes avec `profiles.features.astuces = true` (`state.astucesOn`, `js/account.js`) ; jamais en ancien mode GitHub.
  Sur téléphone, il remplace Bachotage dans la barre du bas (Bachotage passe dans « Plus »).
- Tables dédiées (`tools/supabase-astuces.sql`) : `astuce_paquets` (matière › chapitre, indépendants des paquets de cartes),
  `astuces` (`srs` jsonb, `due`, `due_at`, favori, photo, `a_completer`), `astuce_revisions` (mode `srs`/`test`/`epreuve`, note 1–3).
  RLS « chacun ses lignes ». Bucket privé `astuces-photos`.
- **Séparation totale de la révision des cartes** : rien dans `progress.json`, `dailyQueue`, la série, `stats.js`, `reminders.mjs`
  ni `admin_stats`. `scheduler.js` et `store.js` ne sont pas modifiés (on importe seulement `schedule`, `previewAll`…).
- Révision espacée : `schedule()` avec les réglages des cartes, seedKey `astuce:<id>`, notes 1/2/3 (Raté, Hésité, Instantané).
  Test complet et « Avant l'épreuve » n'écrivent que l'historique (pas la planification).
- Modules : `astuces.js` (liste, filtres, paquets, formulaire, ajout rapide), `astuces-data.js` (accès aux tables, fragilité),
  `astuces-revision.js` (sessions et bilan), `astuces-test.js`, `astuces-photo.js`, `astuces-stats.js`, `astuces-chat.js`.

## Assistant (`js/astuces-chat.js`, `server/assistant-worker.py`)
- `tools/supabase-astuces-chat.sql` : table `astuce_chat_messages` (une conversation par compte), fonctions `asc_*`
  (le site n'écrit que par elles), bucket privé `astuces-chat`, Realtime.
- Limites : 40 messages/jour/compte, 4 000 caractères, 4 pièces jointes (photo ~200 Ko compressée, PDF ≤ 20 Mo),
  un seul message en cours.
- Worker séparé de `pdf-worker.py` (un PDF peut bloquer 25 min) : Realtime, un message à la fois, `claude -p` restreint
  (Read/Write dans un dossier temporaire), **Sonnet** (`FC_ASSISTANT_MODEL`), délai 3 min (8 min avec un PDF),
  JSON validé en Python avec un nouvel essai, contexte = 20 derniers messages + paquets + 300 astuces récentes
  (`FC_ASSISTANT_MAX_ASTUCES`) + celles des paquets cités. Clé dédiée `ASSISTANT_SECRET_KEY`. Consignes : `server/assistant-prompt.md`.
- **Le worker n'écrit jamais dans `astuces` ni `astuce_paquets`** : c'est le site qui enregistre un brouillon validé
  (`saveAstuce`, `createPaquet`, RLS). Brouillons : astuce, modification (champs autorisés seulement), paquet.
- Notification : envoyée 8 s après la réponse seulement si `lu_at` est vide (le site marque la réponse lue quand
  l'appli est au premier plan) ; Safari iOS retire l'abonnement si un push n'est pas affiché, d'où ce mécanisme.

## Conventions
- Tout en français : interface, commentaires, messages de commit. 2 espaces, apostrophes simples, `$()` pour `getElementById`.
- Texte saisi : toujours `escapeHtml` / `textHtml` / `renderFace` (MathJax 3 via `typeset()`).
- CSS : variables uniquement (7 chartes × clair/sombre, `css/themes.css` est généré) ; préfixe par fonction (`as-`, `asc-`…).
- SQL : un fichier `tools/supabase-*.sql` par fonction, relançable sans risque ; l'utilisateur le lance lui-même.
- Méthode de travail : plan d'abord et validation ; checklist de tests ; **ni commit ni push sans « publie »**.
- Pas de tests automatiques ni de linter : vérifier avec `node --check` et des captures (Chrome sans interface).

## Points d'attention
- Ajouter une vue ou un onglet : `TABS`, `showView` (correspondance vue → onglet, libellés, « Plus », `in-session`) et
  `refreshIfIdle` dans `js/ui.js`, `state.views` et les `bind*` dans `js/app.js`, la nav et `#moreSheet` dans `index.html`.
- Ne jamais donner au `<body>` une classe déjà utilisée par un composant (le conflit `as-list` avait décalé la liste).
- Formules longues : `contain: inline-size` + défilement horizontal dans leur cadre, sinon elles élargissent la page.
- Chat sur téléphone : la vue est fixée sur `visualViewport` (clavier iOS) ; le défilement de Safari faussait la hauteur.
- Identifiants Supabase en minuscules (`louison-bleger`). Une clé secrète Supabase ne se restreint pas à certaines tables.
