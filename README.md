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
- Notifications de rappel (cartes du jour, série) envoyées par GitHub Actions ; sur iPhone, depuis l'appli ajoutée à l'écran d'accueil.
- Sept chartes graphiques au choix (Cahier, Tableau, Épuré, Bibliothèque, Néo-brutal, Pastel, Terminal), chacune en clair et en sombre.
- Planificateur d'examen : pour chaque DS ou colle du calendrier avec ses chapitres, une dose quotidienne de cartes s'ajoute à la révision du jour (tout découvert avant les 3 derniers jours, puis tout revu une dernière fois).
- Import et export de paquets Anki (.apkg), images et textes à trous compris (Réglages › Paquets Anki).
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
js/classeur.js        onglet Classeur : liste, ajout, modification des documents
js/viewer.js          lecteur PDF (PDF.js) et annotations
js/carnets.js         carnets de citations et de résumés (carnets/*.json du dépôt privé)
js/anki.js            import et export de paquets Anki (.apkg)
vendor/               JSZip, sql.js et fzstd (lecture et écriture des paquets Anki)
js/agenda.js          onglet Calendrier (stocké dans agenda.json du dépôt privé)
js/notifs.js          réglages des notifications et abonnement de l'appareil
sw.js                 service worker : affiche les notifications reçues
tools/notify.mjs      calcul et envoi des rappels (lancé par le workflow du dépôt privé)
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
  `sudo cp server/flashcards-pdf.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now flashcards-pdf`.
  Journal : `journalctl -u flashcards-pdf -f`. Après une mise à jour du script : `sudo systemctl restart flashcards-pdf`.
- `claude` est lancé en mode `--restricted` avec seulement Read et Write, dans un dossier temporaire, sans la clé
  dans son environnement : il ne voit que le PDF et le fichier de cartes qu'il écrit.

## Classeur

Les PDF sont stockés dans le dépôt privé de sauvegarde :

```
classeur/index.json          liste des documents (nom, type, chapitre…)
classeur/files/<id>.pdf      les PDF
classeur/notes/<id>.json     surlignages, notes et dessins de chaque document
```

Chaque cours importé pour générer des cartes y est rangé automatiquement, dans le chapitre de ses cartes.

## Notifications

Le dépôt privé contient `.github/workflows/notify.yml`, qui lance `tools/notify.mjs` de ce dépôt à la 17e minute
de chaque heure (de 5 h à 23 h), et dès que les réglages changent. Fichiers du dépôt privé :

```
notifications/config.json   réglages (heures des rappels) et abonnement de chaque appareil, écrits par l'appli
notifications/vapid.json    clés VAPID (la clé privée sert au workflow)
notifications/state.json    rappels déjà envoyés aujourd'hui, abonnements expirés (écrit par le workflow)
```

Sur iPhone (iOS 16.4 ou plus) : Safari → Partager → Sur l'écran d'accueil, ouvrir l'appli depuis l'icône,
recoller le jeton GitHub, puis Réglages → Notifications → Activer.
