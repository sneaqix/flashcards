// Onglet Astuces : accès aux tables Supabase (tools/supabase-astuces.sql), copie en mémoire et planification.
// Complètement séparé des cartes : rien dans progress.json, ni dans la révision du jour. La planification
// reprend l'algorithme des cartes (schedule() de js/scheduler.js) avec les mêmes réglages.
import { state } from './ui.js?v=20261205225136';
import { schedule, previewAll, formatDelay, today } from './scheduler.js?v=20261205225136';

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

// f : { declencheur, reflexe, exemple, paquet_id, type_erreur }. L'astuce reste « à compléter » tant que le réflexe est vide.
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
  const rows = id
    ? await state.gh.rest('PATCH', 'astuces?id=eq.' + enc(id), body)
    : await state.gh.rest('POST', 'astuces', body);
  if (!rows || !rows[0]) throw new Error('Astuce introuvable : elle a peut-être été supprimée ailleurs.');
  return replaceItem(rows[0]);
}

export async function deleteAstuce(id) {
  await state.gh.rest('DELETE', 'astuces?id=eq.' + enc(id));
  ast.items = ast.items.filter((a) => a.id !== id);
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
    await state.gh.rest('POST', 'astuce_revisions', {
      astuce_id: a.id,
      jour: today(now),
      mode: 'srs',
      note: g,
      ivl: learning ? 0 : st.ivl,
      temps_ms: Math.round(Math.min(Math.max(0, ms), 60000)), // au-delà d'une minute, on considère une pause
    });
  } catch (e) {
    console.warn('Historique de révision non enregistré', e);
    logged = false;
  }
  return { row, logged };
}
