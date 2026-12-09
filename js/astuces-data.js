// Onglet Astuces : accès aux tables Supabase (tools/supabase-astuces.sql), copie en mémoire et planification.
// Complètement séparé des cartes : rien dans progress.json, ni dans la révision du jour. La planification
// reprend l'algorithme des cartes (schedule() de js/scheduler.js) avec les mêmes réglages.
import { state } from './ui.js?v=20261209205248';
import { schedule, previewAll, formatDelay, today, retrievability, daysBetween } from './scheduler.js?v=20261209205248';

// Types d'erreur : code enregistré, sigle affiché (avec accents), nom.
export const TYPES_ERREUR = [
  ['CO', 'CO', 'Cours'],
  ['ME', 'MÉ', 'Méthode'],
  ['RA', 'RA', 'Raisonnement'],
  ['RE', 'RÉ', 'Rédaction'],
  ['CA', 'CA', 'Calcul'],
  ['TP', 'TP', 'Temps'],
];
export function typeInfo(code) {
  const t = TYPES_ERREUR.find((x) => x[0] === code);
  return t ? { code: t[0], sigle: t[1], nom: t[2] } : null;
}

// Une astuce en apprentissage peut être revue jusqu'à 20 minutes avant l'heure prévue.
export const LEARN_AHEAD = 20 * 60000;

// Copie en mémoire, lue à la première ouverture de l'onglet (ou avec « Actualiser »).
export const ast = { loaded: false, loading: null, paquets: [], items: [] };

const enc = encodeURIComponent;

// Lit toutes les lignes d'une table, par tranches de 1000 (limite par défaut de Supabase).
async function getAll(path) {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const rows = await state.gh.rest('GET', path + '&limit=1000&offset=' + offset);
    out.push(...(rows || []));
    if (!rows || rows.length < 1000) return out;
  }
}

export function loadAstuces(force = false) {
  if (ast.loading) return ast.loading;
  if (ast.loaded && !force) return Promise.resolve();
  ast.loading = (async () => {
    const [paquets, items] = await Promise.all([
      getAll('astuce_paquets?select=*&order=matiere.asc,ordre.asc,created_at.asc'),
      getAll('astuces?select=*&order=created_at.desc'),
    ]);
    ast.paquets = paquets;
    ast.items = items;
    ast.loaded = true;
  })().finally(() => { ast.loading = null; });
  return ast.loading;
}

// ---------- Paquets ----------
const sameText = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const byName = (a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' });

export function paquetOf(a) {
  return (a && a.paquet_id && ast.paquets.find((p) => p.id === a.paquet_id)) || null;
}
export function paquetLabel(p) {
  return p ? p.matiere + ' · ' + p.nom : 'Sans paquet';
}
// Matières (ordre alphabétique) et leurs chapitres (dans l'ordre choisi).
export function matieres() {
  const map = new Map();
  ast.paquets.forEach((p) => {
    if (!map.has(p.matiere)) map.set(p.matiere, []);
    map.get(p.matiere).push(p);
  });
  return [...map.entries()].sort((a, b) => byName(a[0], b[0]))
    .map(([nom, chapitres]) => ({ nom, chapitres: chapitres.sort((a, b) => a.ordre - b.ordre || byName(a.nom, b.nom)) }));
}

export async function createPaquet(matiere, nom) {
  matiere = matiere.trim(); nom = nom.trim();
  if (!matiere) throw new Error('Donne un nom à la matière.');
  if (!nom) throw new Error('Donne un nom au chapitre.');
  // Matière déjà existante écrite autrement (« maths » pour « Maths ») : on reprend son nom.
  const known = ast.paquets.find((p) => sameText(p.matiere, matiere));
  if (known) matiere = known.matiere;
  if (ast.paquets.some((p) => p.matiere === matiere && sameText(p.nom, nom))) throw new Error('Ce chapitre existe déjà.');
  const ordre = Math.max(0, ...ast.paquets.filter((p) => p.matiere === matiere).map((p) => p.ordre)) + 1;
  const [row] = await state.gh.rest('POST', 'astuce_paquets', { matiere, nom, ordre });
  ast.paquets.push(row);
  return row;
}

export async function renamePaquet(id, nom) {
  nom = nom.trim();
  if (!nom) throw new Error('Donne un nom au chapitre.');
  const p = ast.paquets.find((x) => x.id === id);
  if (ast.paquets.some((x) => x.id !== id && x.matiere === p.matiere && sameText(x.nom, nom))) throw new Error('Ce chapitre existe déjà.');
  const [row] = await state.gh.rest('PATCH', 'astuce_paquets?id=eq.' + enc(id), { nom });
  Object.assign(p, row);
}

// Renommer vers une matière qui existe déjà réunit les deux.
export async function renameMatiere(old, nouveau) {
  nouveau = nouveau.trim();
  if (!nouveau) throw new Error('Donne un nom à la matière.');
  const known = ast.paquets.find((p) => p.matiere !== old && sameText(p.matiere, nouveau));
  if (known) nouveau = known.matiere;
  const rows = await state.gh.rest('PATCH', 'astuce_paquets?matiere=eq.' + enc(old), { matiere: nouveau });
  (rows || []).forEach((row) => { const p = ast.paquets.find((x) => x.id === row.id); if (p) Object.assign(p, row); });
}

// Les astuces des paquets supprimés passent en « sans paquet » (on delete set null dans la base).
function forgetPaquets(ids) {
  ast.paquets = ast.paquets.filter((p) => !ids.includes(p.id));
  ast.items.forEach((a) => { if (ids.includes(a.paquet_id)) a.paquet_id = null; });
}
export async function deletePaquet(id) {
  await state.gh.rest('DELETE', 'astuce_paquets?id=eq.' + enc(id));
  forgetPaquets([id]);
}
export async function deleteMatiere(matiere) {
  await state.gh.rest('DELETE', 'astuce_paquets?matiere=eq.' + enc(matiere));
  forgetPaquets(ast.paquets.filter((p) => p.matiere === matiere).map((p) => p.id));
}

// ---------- Astuces ----------
function replaceItem(row) {
  const i = ast.items.findIndex((a) => a.id === row.id);
  if (i >= 0) ast.items[i] = row; else ast.items.unshift(row);
  return row;
}

// f : { declencheur, reflexe, exemple, paquet_id, type_erreur, favori? }. L'astuce reste « à compléter » tant que le réflexe est vide.
export async function saveAstuce(id, f) {
  const declencheur = (f.declencheur || '').trim();
  if (!declencheur) throw new Error('Le déclencheur (« Si je vois… ») est obligatoire.');
  const reflexe = (f.reflexe || '').trim();
  const body = {
    declencheur,
    reflexe,
    exemple: (f.exemple || '').trim() || null,
    paquet_id: f.paquet_id || null,
    type_erreur: f.type_erreur || null,
    a_completer: !reflexe,
  };
  if (f.favori !== undefined) body.favori = !!f.favori;
  const rows = id
    ? await state.gh.rest('PATCH', 'astuces?id=eq.' + enc(id), body)
    : await state.gh.rest('POST', 'astuces', body);
  if (!rows || !rows[0]) throw new Error('Astuce introuvable : elle a peut-être été supprimée ailleurs.');
  return replaceItem(rows[0]);
}

export async function deleteAstuce(id) {
  await state.gh.rest('DELETE', 'astuces?id=eq.' + enc(id));
  ast.items = ast.items.filter((a) => a.id !== id);
  hist.rows = hist.rows.filter((r) => r.astuce_id !== id);
}

// path : chemin de la photo dans le bucket, ou null pour la retirer (le fichier est géré par js/astuces-photo.js).
export async function setPhoto(a, path) {
  const rows = await state.gh.rest('PATCH', 'astuces?id=eq.' + enc(a.id), { photo: path || null });
  if (!rows || !rows[0]) throw new Error('Astuce introuvable : elle a peut-être été supprimée ailleurs.');
  return replaceItem(rows[0]);
}

export async function setFavori(a, on) {
  const rows = await state.gh.rest('PATCH', 'astuces?id=eq.' + enc(a.id), { favori: !!on });
  if (!rows || !rows[0]) throw new Error('Astuce introuvable : elle a peut-être été supprimée ailleurs.');
  return replaceItem(rows[0]);
}

// ---------- Révision espacée ----------
// État FSRS de l'astuce, ou null si elle n'a jamais été revue.
function srsOf(a) {
  return a.srs && a.srs.state && a.srs.state !== 'new' ? a.srs : null;
}
// Moment à partir duquel l'astuce est à revoir (ms) : 0 pour une nouvelle.
export function dueTime(a) {
  const st = srsOf(a);
  if (!st) return 0;
  if (st.state !== 'review') return st.dueAt || 0;
  return st.due <= today() ? 0 : Infinity;
}
// À revoir maintenant : jamais vue, en révision et due aujourd'hui, ou en apprentissage (bientôt).
// Les astuces à compléter ne sont jamais proposées.
export function isDue(a, now = Date.now()) {
  if (a.a_completer) return false;
  return dueTime(a) <= now + LEARN_AHEAD;
}
export const isNew = (a) => !srsOf(a);

// Délais affichés sous les trois boutons (Raté, Hésité, Instantané = notes FSRS 1, 2, 3).
export function gradePreviews(a, now = Date.now()) {
  return previewAll(srsOf(a), now, state.progress.settings, 'astuce:' + a.id).slice(0, 3).map((next) => formatDelay(next, now));
}

// Enregistre une note (1 à 3) : nouvel état de l'astuce, puis une ligne d'historique.
// Si l'astuce n'a pas pu être mise à jour, rien n'est changé (erreur levée) ; si seule la ligne d'historique
// échoue, la note compte quand même et { logged: false } est renvoyé.
export async function recordGrade(a, g, ms = 0, now = Date.now()) {
  const st = schedule(srsOf(a), g, now, state.progress.settings, 'astuce:' + a.id);
  const learning = st.state !== 'review';
  const rows = await state.gh.rest('PATCH', 'astuces?id=eq.' + enc(a.id), {
    srs: st,
    due: st.due,
    due_at: learning && st.dueAt ? new Date(st.dueAt).toISOString() : null,
  });
  if (!rows || !rows[0]) throw new Error('Astuce introuvable : elle a peut-être été supprimée ailleurs.');
  const row = replaceItem(rows[0]);
  let logged = true;
  try {
    await insertRevision(a, 'srs', g, ms, now, learning ? 0 : st.ivl);
  } catch (e) {
    console.warn('Historique de révision non enregistré', e);
    logged = false;
  }
  return { row, logged };
}

async function insertRevision(a, mode, note, ms, now, ivl = null) {
  const rows = await state.gh.rest('POST', 'astuce_revisions', {
    astuce_id: a.id,
    jour: today(now),
    mode,
    note,
    ivl,
    temps_ms: Math.round(Math.min(Math.max(0, ms), 60000)), // au-delà d'une minute, on considère une pause
  });
  if (hist.loaded && rows && rows[0]) hist.rows.unshift(rows[0]);
}

// ---------- Test complet et « Avant l'épreuve » ----------
// Une réponse (1 Faux, 2 Hésitant, 3 Su) n'écrit qu'une ligne d'historique : la planification ne change pas.
export async function logResult(a, mode, note, ms = 0, now = Date.now()) {
  await insertRevision(a, mode, note, ms, now);
}

// Historique récent (tous modes), lu seulement pour calculer la fragilité. rows : du plus récent au plus ancien.
// days : fenêtre lue (Infinity pour tout l'historique, utile aux statistiques). Relue si une fenêtre plus large est demandée.
export const hist = { loaded: false, loading: null, days: 0, rows: [] };
export async function loadHistory(days = 180) {
  if (hist.loading) await hist.loading.catch(() => {});
  if (hist.loaded && hist.days >= days) return;
  const since = Number.isFinite(days) ? '&at=gte.' + enc(new Date(Date.now() - days * 86400000).toISOString()) : '';
  hist.loading = getAll('astuce_revisions?select=astuce_id,note,mode,at,jour' + since + '&order=at.desc')
    .then((rows) => { hist.rows = rows; hist.days = days; hist.loaded = true; })
    .finally(() => { hist.loading = null; });
  return hist.loading;
}
// Notes de chaque astuce, de la plus récente à la plus ancienne : Map id -> [note, …].
export function notesByAstuce() {
  const map = new Map();
  hist.rows.forEach((r) => {
    if (!map.has(r.astuce_id)) map.set(r.astuce_id, []);
    map.get(r.astuce_id).push(r.note);
  });
  return map;
}

// Fragilité de 0 (solide) à 1 (fragile) et sa raison principale, pour « Avant l'épreuve » :
//   0,5 × (1 − R)  R : probabilité de s'en souvenir aujourd'hui (FSRS) ; 0,4 si jamais révisée, 0,5 en apprentissage ;
//   0,3 × les 3 dernières notes, tous modes (1 → 1, 2 → 0,5, 3 → 0) ;
//   0,1 × les oublis (plafonnés à 5) ;
//   0,1 × la difficulté FSRS (1 à 10 ramenée entre 0 et 1).
export function fragility(a, notes = [], now = Date.now()) {
  const st = srsOf(a);
  const day = today(now);
  let R, srsReason;
  if (!st) { R = 0.4; srsReason = 'jamais révisée'; } else if (st.state !== 'review') { R = 0.5; srsReason = 'en cours d\'apprentissage'; } else {
    R = retrievability(Math.max(0, daysBetween(st.lastDay || day, day)), st.S || 1);
    srsReason = 'souvenir estimé à ' + Math.round(R * 100) + ' %';
  }
  const recent = notes.slice(0, 3);
  const bad = recent.length ? recent.reduce((s, n) => s + (3 - n) / 2, 0) / recent.length : 0;
  const l = (st && st.l) || 0;
  const parts = [
    [0.5 * (1 - R), srsReason],
    [0.3 * bad, notes[0] === 1 ? 'ratée la dernière fois' : 'hésitations récentes'],
    [0.1 * Math.min(l, 5) / 5, 'oubliée ' + l + ' fois'],
    [0.1 * (st && st.D ? (st.D - 1) / 9 : 0), 'jugée difficile'],
  ];
  const score = parts.reduce((s, p) => s + p[0], 0);
  const main = parts.reduce((m, p) => (p[0] > m[0] ? p : m), parts[0]);
  return { score, reason: score < 0.1 ? 'plutôt solide' : main[1] };
}
