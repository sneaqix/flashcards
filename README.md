# flashcards

Appli web de flashcards pour réviser la prépa TSI, sur PC et téléphone : https://sneaqix.github.io/flashcards/

- Révision du jour planifiée par l'algorithme FSRS (comme Anki) : 4 boutons (À revoir, Difficile, Correct, Facile),
  étapes d'apprentissage dans la journée, intervalles qui grandissent jusqu'à l'intervalle maximum.
- Cartes inversées, réponses à taper et choix multiples, au choix pour chaque carte.
- Bachotage (cartes, QCM ou associations), sans toucher à la progression.
- Éditeur de cartes intégré (formules LaTeX, images), utilisable pendant la révision, avec recherche globale et filtres.
- Import d'un cours en PDF : le serveur de la classe génère les cartes avec Claude (classiques, QCM, textes à trous, à taper), à relire avant ajout ; statut suivi en direct.
- Classeur : cours, TD et DS en PDF rangés par chapitre (dépôt privé), lecteur intégré avec surlignage,
  notes, dessin à main levée et création de cartes depuis un passage surligné.
- Calendrier (vue Semaine, inspiré de Rappels) : devoirs, DS, colles et tâches avec matière, chapitres, heure,
  priorité, drapeau, étapes et notes ; bachotage des chapitres d'un DS ou d'une colle.
- Carnets de français-philo (thème « Les arcanes de la création ») : citations par œuvre (page, citation,
  contexte, justification, triées par page) et résumés des chapitres, un onglet par œuvre.
- Statistiques détaillées (depuis les Réglages) et réglages par matière.
- Ordre des paquets (Réglages › Ordre des paquets, ou au moment d'importer un PDF) : dans chaque matière, les nouvelles cartes
  sortent d'abord du paquet classé 1er, puis du 2e quand le 1er n'en a plus ; les paquets sans priorité viennent ensuite.
- Notifications web envoyées par le serveur de la classe : rappels (cartes du jour, série) et « cartes générées » à la fin d'un import de PDF ; sur iPhone, depuis l'appli ajoutée à l'écran d'accueil.
- Sept chartes graphiques au choix (Cahier, Tableau, Épuré, Bibliothèque, Néo-brutal, Pastel, Terminal), chacune en clair et en sombre.
- Planificateur d'examen : pour chaque DS ou colle du calendrier avec ses chapitres, une dose quotidienne de cartes s'ajoute à la révision du jour (tout découvert avant les 3 derniers jours, puis tout revu une dernière fois).
- Import et export de paquets Anki (.apkg), images et textes à trous compris (Réglages › Paquets Anki).
- Astuces (comptes activés seulement) : réflexes « Si je vois… → Je pense à… » en LaTeX, rangés dans leurs propres
  paquets (matière › chapitre), avec type d'erreur, photo, favoris, ajout rapide, révision espacée séparée des cartes,
  test complet, mode « Avant l'épreuve », statistiques, et un assistant (Claude, sur le serveur) qui propose des
  astuces à valider à partir de tes explications, photos et PDF.
- Progression synchronisée dans un dépôt privé GitHub.

## Organisation

```
index.html            page de l'appli
css/app.css           styles
css/themes.css        chartes graphiques (générées par tools/gen_themes.py)
js/theme.js           choix de la charte et du mode clair / sombre
js/app.js             point d'entrée et navigation
js/scheduler.js       algorithme de planification (FSRS + étapes d'apprentissage)
js/store.js           progression, journal quotidien, fusion entre appareils, file du jour
js/review.js          accueil et session de révision
js/editor.js          onglet Cartes : recherche, filtres, éditeur
js/practice.js        bachotage et associations
js/stats.js           statistiques
js/settings.js        réglages
js/sync.js            synchronisation et chargement des cartes
js/github.js          accès à l'API GitHub
js/importer.js        import d'un cours : envoi au serveur, suivi en direct, relecture
js/deckrank.js        ordre de priorité des paquets (settings.deckRank)
js/classeur.js        onglet Classeur : liste, ajout, modification des documents
js/viewer.js          lecteur PDF (PDF.js) et annotations
js/carnets.js         carnets de citations et de résumés (carnets/*.json du dépôt privé)
js/anki.js            import et export de paquets Anki (.apkg)
js/astuces.js         onglet Astuces : liste, filtres, paquets, formulaire, ajout rapide
js/astuces-data.js    accès aux tables des astuces (Supabase) et planification
js/astuces-revision.js  sessions de révision des astuces (espacée, test complet, avant l'épreuve) et bilan
js/astuces-test.js    préparation du test complet et du mode « Avant l'épreuve »
js/astuces-photo.js   photos des astuces : compression (~200 Ko), envoi, lecture, suppression
js/astuces-stats.js   section « Astuces » de l'onglet Statistiques
js/astuces-chat.js    assistant de l'onglet Astuces : conversation, pièces jointes, brouillons à valider
js/symbar.js          barre de symboles LaTeX (insère au curseur, garde le clavier du téléphone ouvert)
server/assistant-worker.py  serveur de l'assistant (Claude Code non interactif), consignes dans server/assistant-prompt.md
vendor/               JSZip, sql.js et fzstd (lecture et écriture des paquets Anki)
js/agenda.js          onglet Calendrier (stocké dans agenda.json du dépôt privé)
js/notifs.js          réglages des notifications et abonnement de l'appareil
sw.js                 service worker : affiche les notifications reçues
tools/reminders.mjs   calcul et envoi des rappels d'un compte (partagé par les deux scripts ci-dessous)
server/notify.mjs     envoi des notifications par le serveur (rappels, cartes générées)
server/skolengo-sync.mjs  emploi du temps, devoirs et notes de l'ENT (voir plus bas)
js/entsync.js         bouton « Actualiser » et état de la synchronisation Skolengo
js/entlink.js         connexion de l'ENT de chaque compte (Réglages › Mon ENT)
tools/edt.mjs         ancienne récupération par le workflow du dépôt privé (remplacée par le serveur)
tools/notify.mjs      ancien envoi par le workflow du dépôt privé (lancement manuel seulement)
tools/webpush.mjs     envoi Web Push (chiffrement RFC 8291, VAPID) sans dépendance
tools/bump_version.py numéro de version anti-cache, à lancer avant chaque publication
decks/index.json      liste des matières et de leurs chapitres
decks/<matière>/*.json  un fichier par chapitre
images/               images ajoutées aux cartes
```

## Format d'un chapitre

```json
{
  "id": "maths-dl",
  "nom": "Développements limités",
  "cartes": [
    { "id": "exp", "q": "DL de $e^x$ en $0$", "r": "$$e^x = \\sum_{k=0}^{n} \\frac{x^k}{k!} + o(x^n)$$", "img_r": "images/exemple.jpg" }
  ]
}
```

`q` est la question, `r` la réponse, `img_q` et `img_r` des images facultatives.
Champs facultatifs : `inverse: true` (crée aussi la carte réponse → question), `mode: "saisie"` ou `"qcm"`,
`attendu` (réponse courte attendue, par défaut la première ligne de `r`, alternatives séparées par `/`),
`choix` (liste de mauvaises réponses pour le QCM, sinon tirées des autres cartes du chapitre). Les formules s'écrivent entre `$...$` (dans le texte) ou `$$...$$` (centrées).

## Synchronisation

1. Créer un dépôt **privé** vide, par exemple `flashcards-data`, avec un README.
2. Créer un jeton *fine-grained* (GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens) limité aux dépôts `flashcards` et `flashcards-data`, avec la permission **Contents : Read and write**.
3. Dans l'appli, onglet Réglages : coller le jeton et les deux noms de dépôts, puis « Enregistrer et synchroniser ». À refaire une fois sur chaque appareil.

La progression est stockée dans `progress.json` du dépôt privé. Le jeton reste dans le navigateur de l'appareil.

## Import de cours (serveur de la classe)

Onglet Cartes, « Importer un cours (PDF) » : choisir le PDF (20 Mo au plus), la destination, le nombre et les types
de cartes, puis « Générer ». Réservé aux comptes. Le PDF part dans Supabase, le serveur le traite avec Claude,
et les cartes apparaissent à relire dans l'appli (même après l'avoir fermée, ou sur un autre appareil).
Claude classe les cartes de la plus utile à la moins utile (en suivant les consignes de l'élève quand elles parlent
d'utilité ou de fréquence) : comme dans les autres paquets, c'est l'ordre des cartes qui fait leur priorité.

```
tools/supabase-pdf.sql         table pdf_jobs, bucket pdf-imports, quota et file d'attente (à lancer dans le SQL Editor)
server/pdf-worker.py           script du serveur : écoute pdf_jobs (Realtime), lance claude -p, écrit les cartes
server/flashcards-pdf.service  service systemd qui fait tourner le script
```

- Limites vérifiées par Supabase : 20 Mo par PDF, 3 envois par compte et par jour (heure de Paris),
  sauf les comptes avec `features.pdfIllimite`. Un seul PDF traité à la fois, dans l'ordre d'arrivée.
- Le PDF est supprimé après la génération, ou après la relecture si « Ranger aussi ce PDF dans le classeur » est coché.
- Sur le serveur : clé secrète Supabase dans `~/.config/flashcards-worker/.env` (chmod 600), jamais dans le dépôt :

  ```
  SUPABASE_URL=https://nqrnqpoklbcfncyxagcz.supabase.co
  SUPABASE_SECRET_KEY=sb_secret_...
  ```
- Installation : `sudo apt install python3-websockets`, puis
  `cp server/flashcards-pdf.service ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now flashcards-pdf`.
  Journal : `journalctl --user -u flashcards-pdf -f`. Après une mise à jour du script : `systemctl --user restart flashcards-pdf`.
- `claude` est lancé en mode `--restricted` avec seulement Read et Write, dans un dossier temporaire, sans la clé
  dans son environnement : il ne voit que le PDF et le fichier de cartes qu'il écrit.

## Astuces

Onglet personnel de « réflexes » : un **déclencheur** (« Si je vois… »), un **réflexe** (« Je pense à… »), un exemple ou
piège facultatif, tous en LaTeX, avec un paquet et un type d'erreur facultatifs (CO cours, MÉ méthode, RA raisonnement,
RÉ rédaction, CA calcul, TP temps). Réservé aux comptes Supabase dont `profiles.features` contient `"astuces": true`.
Sur téléphone, l'onglet prend alors la place de Bachotage dans la barre du bas (Bachotage passe dans « Plus ») ;
sur ordinateur, il s'ajoute à la barre latérale. Pour les autres comptes et l'ancien mode GitHub, rien ne change.

- **Paquets d'astuces** propres à l'onglet (matière › chapitre), indépendants des paquets de cartes. Supprimer un
  chapitre ou une matière ne supprime pas ses astuces : elles passent en « sans paquet ».
- **Ajout rapide** (bouton « + Nouvelle astuce ») : seul le déclencheur est demandé. Tant que le réflexe est vide,
  l'astuce est « à compléter » et n'est pas proposée en révision.
- **Révision espacée** avec le même algorithme et les mêmes réglages que les cartes (`schedule()` de
  `js/scheduler.js`), trois boutons : Raté (note 1), Hésité (2), Instantané (3). Pas de limite de nouvelles astuces.
  Une astuce en apprentissage peut revenir jusqu'à 20 minutes avant l'heure prévue.
- **Favoris** : étoile sur chaque astuce (liste, fiche, carte en révision, touche F), filtre « ★ Favoris ».
- **Test complet** : toutes les astuces des paquets cochés (dues ou non), éventuellement seulement les favoris ou
  certains types d'erreur, 10, 20 ou toutes, dans un ordre aléatoire ; boutons Faux / Hésitant / Su, puis bilan
  avec les rouges et les oranges et « Refaire les rouges et oranges ».
- **Avant l'épreuve** : les favoris des paquets cochés, plus les 10, 15 ou 30 astuces les plus fragiles. La fragilité
  (de 0 à 1, `fragility()` de `js/astuces-data.js`) combine la probabilité de s'en souvenir aujourd'hui (FSRS, 50 %),
  les trois dernières notes de l'historique, tous modes (30 %), les oublis (10 %) et la difficulté FSRS (10 %).
- Le test complet et « Avant l'épreuve » **ne changent pas la planification** : seules les réponses sont gardées
  dans `astuce_revisions` (mode `test` ou `epreuve`).
- **Photo** facultative (une par astuce), affichée au verso pendant les révisions. Compressée dans le navigateur
  (côté le plus long à 1600 px au plus, JPEG d'environ 200 Ko) puis rangée dans le bucket privé `astuces-photos`
  (`<uid>/<astuce>-<aléatoire>.jpg`, 512 Ko au plus) ; le fichier est supprimé quand la photo est remplacée,
  retirée, ou quand l'astuce est supprimée.
- **Statistiques** (en bas de l'onglet Statistiques) : nombre d'astuces, réponses et part de 🟢 sur 30 jours,
  évolution sur 12 semaines (🔴 🟠 🟢), réussite par type d'erreur et par paquet (90 jours), fragilité moyenne,
  astuces les plus ratées. Tous les modes comptent (révision espacée, test complet, avant l'épreuve).
- **Complètement séparée de la révision des cartes** : rien dans `progress.json`, la révision du jour, la série,
  les statistiques, les rappels ni la page Camarades.

```
tools/supabase-astuces.sql   tables astuce_paquets, astuces, astuce_revisions, bucket astuces-photos et leurs règles (à lancer dans le SQL Editor)
```

Activer l'onglet pour un compte (identifiant en minuscules) :

```sql
update public.profiles set features = features || '{"astuces": true}'::jsonb
where username = lower('identifiant') returning username, features;
```

## Assistant de l'onglet Astuces

Bouton « ✨ Assistant » de l'onglet Astuces : on explique une erreur, une méthode ou un piège (barre de symboles et
aperçu LaTeX, photos compressées à ~200 Ko, PDF de 20 Mo au plus) ; l'assistant pose une question si c'est flou, puis
propose des **brouillons** : nouvelle astuce, modification d'une astuce existante (avant / après), nouveau paquet.
Chaque brouillon se valide, se modifie (formulaire complet prérempli) ou s'ignore ; « Tout valider » traite les paquets
d'abord. **L'assistant ne crée rien** : c'est le site qui enregistre un brouillon validé, avec les règles du compte.
Un brouillon proche d'une astuce existante porte « Ressemble à : … ». Une seule conversation par compte
(« Nouvelle conversation » supprime les messages et leurs pièces jointes). Notification web quand la réponse est prête,
si l'appli n'était pas au premier plan (la réponse vue dans l'appli n'est pas notifiée).

```
tools/supabase-astuces-chat.sql      table astuce_chat_messages, fonctions asc_*, bucket astuces-chat (après supabase-astuces.sql)
server/assistant-worker.py           écoute les messages (Realtime), lance claude -p, écrit la réponse
server/assistant-prompt.md           consignes données à Claude (rôle, format, LaTeX, doublons, périmètre)
server/flashcards-assistant.service  service systemd
```

- Limites vérifiées par Supabase : 40 messages par jour et par compte (heure de Paris), 4 000 caractères, 4 pièces
  jointes par message, un seul message en cours. Réservé aux comptes avec `features.astuces`.
- Le serveur traite un message à la fois, avec Sonnet par défaut, 3 minutes au plus (8 minutes si un PDF est joint),
  et un nouvel essai si la réponse de Claude n'est pas un JSON valide. Il donne à Claude les 20 derniers messages,
  les paquets et les astuces du compte (les 300 plus récentes, plus celles des paquets cités dans la conversation).
- Le serveur ne fait que lire `astuces` et `astuce_paquets` ; il n'écrit que par `asc_terminer` / `asc_echouer`.
  `claude` tourne en mode restreint (Read et Write dans un dossier temporaire, sans clé dans son environnement).
- Chaque jour, les fichiers du bucket envoyés il y a plus de 24 h et cités par aucun message sont supprimés.
- Configuration, dans `~/.config/flashcards-worker/.env` (chmod 600) :

  ```
  ASSISTANT_SECRET_KEY=sb_secret_...   clé secrète dédiée (Supabase › Project Settings › API Keys › Secret keys)
  FC_ASSISTANT_MODEL=sonnet            facultatif
  FC_ASSISTANT_MAX_ASTUCES=300         facultatif
  ```
  `SUPABASE_URL` est celle des autres scripts. La notification passe par `server/notify.mjs push`, qui garde ses
  propres variables (`SUPABASE_SECRET_KEY`, `VAPID_PRIVATE_JWK`).
- Ordre d'installation : `tools/supabase-astuces.sql`, activation du compte (`features.astuces`), puis
  `tools/supabase-astuces-chat.sql`, la clé dédiée dans le `.env`, enfin le service.
- Installation : `cp server/flashcards-assistant.service ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now flashcards-assistant`.
  Journal : `journalctl --user -u flashcards-assistant -f`. Après une mise à jour : `systemctl --user restart flashcards-assistant`.

## Classeur

Les PDF sont stockés dans le dépôt privé de sauvegarde :

```
classeur/index.json          liste des documents (nom, type, chapitre…)
classeur/files/<id>.pdf      les PDF
classeur/notes/<id>.json     surlignages, notes et dessins de chaque document
```

Chaque cours importé pour générer des cartes y est rangé automatiquement, dans le chapitre de ses cartes.

## Notifications

Envoyées par le serveur de la classe, pour tous les comptes, avec les mêmes abonnements et la même clé VAPID :

- **rappels** (révision, série) : `flashcards-notify.timer` lance `server/notify.mjs reminders` à chaque heure
  pile, de 5 h à 23 h (heure de Paris). `Persistent=true` : un passage manqué (serveur éteint) est
  rattrapé au démarrage ; un rappel est envoyé jusqu'à 3 h après l'heure choisie ;
- **confirmation** d'un nouvel abonnement : la base ajoute une ligne à `notif_events` quand un compte modifie
  `notifications/config.json` ; `pdf-worker.py` la reçoit (Realtime) et lance `server/notify.mjs reminders --user` ;
- **cartes générées** / **échec de la génération** : `pdf-worker.py` lance `server/notify.mjs job <id>` à la fin
  de chaque demande. Un clic ouvre la relecture (`#import`). Un échec d'envoi n'est que noté dans le journal.

Documents de chaque compte (table `docs`) :

```
notifications/config.json   réglages (heures des rappels) et abonnement de chaque appareil, écrits par l'appli
notifications/state.json    rappels déjà envoyés aujourd'hui, abonnements expirés (écrit par le serveur)
```

Un abonnement expiré (réponse 404 ou 410) est retiré de `config.json`. La clé publique VAPID est dans
`js/notifs.js` ; la clé privée seulement dans `~/.config/flashcards-worker/.env` (chmod 600) :

```
VAPID_PRIVATE_JWK={"kty":"EC","crv":"P-256","x":"...","y":"...","d":"..."}
```

```
tools/supabase-notifs.sql        table notif_events et son déclencheur (à lancer dans le SQL Editor)
server/notify.mjs                reminders | job <id> | test <identifiant> | pubkey   (--dry : sans rien envoyer)
server/flashcards-notify.service exécution des rappels (flock : une seule à la fois)
server/flashcards-notify.timer   chaque heure pile, de 5 h à 23 h
```

- Installation : `sudo apt install nodejs`, puis
  `cp server/flashcards-notify.service server/flashcards-notify.timer ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now flashcards-notify.timer`.
- Journal : `journalctl --user -u flashcards-notify` (rappels) et `journalctl --user -u flashcards-pdf` (confirmations, cartes générées).
- Essai sans envoi : `node server/notify.mjs reminders --dry` ; test sur un compte : `node server/notify.mjs test <identifiant>`.

Sur iPhone (iOS 16.4 ou plus) : Safari → Partager → Sur l'écran d'accueil, ouvrir l'appli depuis l'icône,
se reconnecter, puis Réglages → Notifications → Activer.

## Emploi du temps, devoirs et notes (Skolengo)

Chaque compte connecte son propre compte Mon Bureau Numérique (Réglages › Mon ENT). Le serveur de la classe
récupère ensuite, avec scolengo-api : emploi du temps (semaine précédente et 8 semaines à venir, colles du
groupe à la place des créneaux « COLLES TSI »), devoirs (ajoutés au Calendrier, pièces jointes PDF rangées au
Classeur), notes et moyenne générale du jour. Seuls les documents qui ont changé sont réécrits ; un élément du
Calendrier supprimé ou fait ne revient pas. Les camarades listés dans le partage qui n'ont pas connecté leur ENT
reçoivent une copie de l'emploi du temps du compte source.

**Connexion, sans mot de passe ENT chez nous.** MBN n'accepte qu'une adresse de retour, celle de l'appli mobile
Skolengo (`skoapp-prod://…`), et refuse le flux « appareil ». Donc :

1. Réglages › Mon ENT : texte de consentement et case à cocher ; `ent_link_start()` donne un secret à usage unique ;
2. l'élève se connecte **sur le site de MBN** (lien en `response_mode=form_post`, avec ce secret) ; MBN affiche une
   page blanche qui contient le code de connexion ;
3. le favori « Connexion ENT » lit ce code et revient sur le site (`#ent-code=…`, jamais envoyé à un serveur) ;
4. le site chiffre le code avec la clé publique du serveur (RSA-OAEP) et le dépose (`ent_link_submit`) ;
   `pdf-worker.py` le reçoit (Realtime) et `skolengo-sync.mjs link` l'échange contre les jetons, sur le serveur.

Les jetons et l'état des notifications sont chiffrés en AES-256-GCM (clé `ENT_TOKEN_KEY`, seulement dans le
`.env` du serveur), liés au compte, et rangés dans `ent_accounts` : RLS sans aucune règle, aucun droit pour
`anon`/`authenticated`. Le site ne lit que `ent_status()`. Journaux : un repère anonyme par compte (`#abc123`).

- **toutes les 4 heures** : `flashcards-skolengo.timer` (`Persistent=true`), un compte à la fois, 30 s de pause ;
- **bouton « Actualiser »** (Notes, Emploi du temps), pour les comptes connectés : `request_sync()` impose
  5 minutes entre deux demandes, puis ajoute une ligne à `sync_runs`, reçue en direct par `pdf-worker.py` ;
- **jeton refusé par MBN** : le compte passe en « expiré », n'est plus synchronisé, et l'élève est prévenu
  (notification et message dans l'appli) pour se reconnecter ;
- **notifications** (activables dans Réglages › Notifications) : nouvelle note (clic : `#notes`), nouveau devoir
  (clic : `#calendrier`) ; aussi connexion à l'ENT impossible (une fois par panne), puis « rétablie ».
  Rien n'est envoyé au premier relevé ;
- **« Déconnecter mon ENT et supprimer mes données »** : `ent_disconnect()` retire le jeton et efface emploi du
  temps, notes et historique ; `skolengo-sync.mjs purge` révoque le jeton chez MBN et retire du Calendrier et du
  Classeur ce qui venait de l'ENT.

Fichiers du serveur, dans `~/.config/flashcards-worker/` (chmod 600, jamais dans le dépôt) :

```
.env                              SUPABASE_URL, SUPABASE_SECRET_KEY, ENT_TOKEN_KEY, ENT_LINK_PRIVATE_KEY
skolengo-school.json              le lycée (adresse de connexion de MBN)
skolengo-share.json               { "from": "identifiant", "recipients": ["identifiant" | { "user": "...", "group": "3" }] }
skolengo-colloscope-groupes.json  colles de chaque groupe
```

```
tools/supabase-skolengo.sql         table sync_runs (à lancer dans le SQL Editor)
tools/supabase-ent.sql              ent_accounts, ent_links, ent_purges et leurs fonctions (ensuite)
server/skolengo-sync.mjs            run --all | run --source manuel | link | purge | keys | status
server/flashcards-skolengo.service  passage du minuteur (tous les comptes)
server/flashcards-skolengo.timer    toutes les 4 heures
js/entlink.js                       Réglages › Mon ENT, favori et retour de MBN
```

- Installation : `sudo apt install npm`, `cd server && npm ci`, `node server/skolengo-sync.mjs keys` (crée les
  clés et affiche la clé publique à mettre dans `js/entlink.js`), puis
  `cp server/flashcards-skolengo.service server/flashcards-skolengo.timer ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now flashcards-skolengo.timer`.
- Ouvrir la connexion : fonction `entConnect` d'un compte (phase de test), puis `ent_open = true` dans `app_config`.
- Essai sans rien écrire : `node server/skolengo-sync.mjs run --all --only <identifiant> --dry` ;
  état : `node server/skolengo-sync.mjs status`.
- Journal : `journalctl --user -u flashcards-skolengo` (minuteur) et `journalctl --user -u flashcards-pdf` (connexions, « Actualiser »).

## Services du serveur (systemd --user)

Depuis décembre 2026, les services tournent en **`systemd --user`** (utilisateur `louison`, linger activé), comme ceux d'annales-tsi. On les pilote donc sans sudo, et le tableau de bord du Dell (dell-dashboard) peut les redémarrer.

| Unité | Rôle |
|---|---|
| `flashcards-assistant.service` | assistant de l'onglet Astuces |
| `flashcards-pdf.service` | génération de cartes depuis les PDF |
| `flashcards-notify.timer` → `.service` | rappels, chaque heure de 5 h à 23 h |
| `flashcards-skolengo.timer` → `.service` | synchronisation Skolengo, toutes les 4 h |

Tout (ré)installer après une modification des fichiers `server/*.service|timer` :

```bash
cd ~/flashcards && git pull
cp server/flashcards-*.service server/flashcards-*.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now flashcards-assistant flashcards-pdf flashcards-notify.timer flashcards-skolengo.timer
systemctl --user restart flashcards-assistant flashcards-pdf
```

Migration depuis les anciens services système (à faire une seule fois, avec sudo) :

```bash
sudo systemctl disable --now flashcards-assistant.service flashcards-pdf.service flashcards-notify.timer flashcards-skolengo.timer
sudo rm /etc/systemd/system/flashcards-{assistant,pdf,notify,skolengo}.service /etc/systemd/system/flashcards-{notify,skolengo}.timer
sudo systemctl daemon-reload
```

## Résumé pour dell-dashboard

À chaque passage horaire, `flashcards-notify` écrit le nombre de cartes du jour **d'un seul compte** dans `~/.cache/flashcards-notify/dashboard.json` (chmod 600) : total, nouvelles, détail par matière, série, révisé aujourd'hui. Le calcul est le même que dans l'appli (`computeToday` dans `tools/reminders.mjs`, partagé avec les rappels). Le tableau de bord du Dell lit ce fichier, sans aucun accès à Supabase de son côté.

- Activer : `DASHBOARD_ACCOUNT=<identifiant>` dans `~/.config/flashcards-worker/.env`.
- Écrire tout de suite : `node ~/flashcards/server/notify.mjs dashboard` (`--dry` pour seulement afficher).
