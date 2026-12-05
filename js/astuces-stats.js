// Statistiques des astuces : section « Astuces » en bas de l'onglet Statistiques (comptes avec l'onglet Astuces).
// Calculées sur la table astuce_revisions (tous modes) ; rien ici ne touche aux statistiques des cartes.
import { $, state, escapeHtml, textHtml, typeset, plural } from './ui.js?v=20261206005243';
import { today, addDays, daysBetween } from './scheduler.js?v=20261206005243';
import { barChart, legend, shortDate } from './stats.js?v=20261206005243';
import {
  ast, loadAstuces, hist, loadHistory, notesByAstuce, fragility, matieres, paquetOf, paquetLabel, isDue, TYPES_ERREUR,
} from './astuces-data.js?v=20261206005243';

const WINDOW = 90;  // jours pris en compte pour les taux de réussite par type et par paquet, et les plus ratées
const WEEKS = 12;   // évolution : une barre par semaine

const pct = (a, b) => (b ? Math.round(a / b * 100) + ' %' : '–');

export function renderAstucesStats() {
  const box = $('asStats');
  box.hidden = !state.astucesOn;
  if (!state.astucesOn) return;
  if (ast.loaded && hist.loaded && hist.days === Infinity) { paint(); return; }
  $('asStatsBody').innerHTML = '<p class="sub">Chargement des statistiques des astuces…</p>';
  Promise.all([loadAstuces(), loadHistory(Infinity)])
    .then(() => { if (!$('view-stats').hidden) paint(); })
    .catch((e) => { $('asStatsBody').innerHTML = '<p class="status error">Statistiques des astuces illisibles : ' + escapeHtml(e.message) + '</p>'; });
}

// Réponses par note [rouges, oranges, vertes] d'une liste de lignes d'historique.
function byNote(rows) {
  const n = [0, 0, 0];
  rows.forEach((r) => { if (r.note >= 1 && r.note <= 3) n[r.note - 1]++; });
  return n;
}
const successOf = (rows) => { const n = byNote(rows); return pct(n[2], rows.length); };

function paint() {
  const t = today();
  const ago = (r) => daysBetween(r.jour, t);
  const rows = hist.rows.filter((r) => r.jour && ago(r) >= 0);
  const last30 = rows.filter((r) => ago(r) < 30);
  const recent = rows.filter((r) => ago(r) < WINDOW);
  const byAstuce = new Map();
  recent.forEach((r) => {
    if (!byAstuce.has(r.astuce_id)) byAstuce.set(r.astuce_id, []);
    byAstuce.get(r.astuce_id).push(r);
  });
  const rowsOf = (list) => list.flatMap((a) => byAstuce.get(a.id) || []);
  const items = ast.items;
  const notes = notesByAstuce();
  const frag = new Map(items.map((a) => [a.id, fragility(a, notes.get(a.id) || []).score]));
  const meanFrag = (list) => { const l = list.filter((a) => !a.a_completer); return l.length ? Math.round(l.reduce((s, a) => s + frag.get(a.id), 0) / l.length * 100) + ' %' : '–'; };

  let html = '';

  // 1. Tuiles
  const favs = items.filter((a) => a.favori).length;
  const todo = items.filter((a) => a.a_completer).length;
  const n30 = byNote(last30);
  html += '<div class="tiles">' + [
    [items.length, 'astuces · ' + plural(favs, 'favori', 'favoris') + ' · ' + todo + ' à compléter'],
    [items.filter((a) => isDue(a)).length, 'à revoir aujourd\'hui'],
    [last30.length, plural(last30.length, 'réponse', 'réponses').replace(/^\d+ /, '') + ' en 30 jours'],
    [pct(n30[2], last30.length), 'sues 🟢 en 30 jours (tous modes)'],
  ].map(([v, l]) => '<div class="tile"><div class="v">' + v + '</div><div class="l">' + escapeHtml(l) + '</div></div>').join('') + '</div>';

  // 2. Évolution : réponses par semaine, empilées vert / orange / rouge
  const weeks = Array.from({ length: WEEKS }, () => [0, 0, 0]);
  rows.forEach((r) => {
    const k = Math.floor(ago(r) / 7);
    if (k < WEEKS && r.note >= 1 && r.note <= 3) weeks[WEEKS - 1 - k][r.note - 1]++;
  });
  const weekStart = (i) => addDays(t, -((WEEKS - 1 - i) * 7 + 6));
  const wTotal = weeks.reduce((s, w) => s + w[0] + w[1] + w[2], 0);
  html += '<div class="panel"><h2>Évolution des réponses</h2><div class="chart">' + barChart({
    title: 'Réponses aux astuces par semaine sur ' + WEEKS + ' semaines',
    series: [
      { values: weeks.map((w) => w[2]), cls: 'c-good' },
      { values: weeks.map((w) => w[1]), cls: 'c-hard' },
      { values: weeks.map((w) => w[0]), cls: 'c-bad' },
    ],
    labels: (i) => (i === WEEKS - 1 ? 'auj.' : i % 3 === 0 ? shortDate(weekStart(i)) : null),
    tip: (i) => 'Semaine du ' + shortDate(weekStart(i)) + ' : ' + weeks[i][2] + ' 🟢, ' + weeks[i][1] + ' 🟠, ' + weeks[i][0] + ' 🔴' +
      (weeks[i][0] + weeks[i][1] + weeks[i][2] ? ' (' + pct(weeks[i][2], weeks[i][0] + weeks[i][1] + weeks[i][2]) + ' sues)' : ''),
  }) + legend([['c-good', 'Sues (🟢)'], ['c-hard', 'Hésitations (🟠)'], ['c-bad', 'Ratées (🔴)']]) + '</div>' +
    '<p class="sub">' + plural(wTotal, 'réponse', 'réponses') + ' en ' + WEEKS + ' semaines, révision espacée, tests et « Avant l\'épreuve » compris.</p></div>';

  // 3. Par type d'erreur
  const typeRows = TYPES_ERREUR.map(([code, sigle, nom]) => ({ label: sigle, title: nom, list: items.filter((a) => a.type_erreur === code) }))
    .concat([{ label: '—', title: 'Sans type', list: items.filter((a) => !a.type_erreur) }])
    .filter((x) => x.list.length);
  html += '<div class="panel"><h2>Par type d\'erreur</h2>' + (typeRows.length ? '<div class="hbars">' + typeRows.map((x) => {
    const r = rowsOf(x.list);
    const n = byNote(r);
    const w = r.length ? n[2] / r.length * 100 : 0;
    return '<div class="hbar" title="' + escapeHtml(x.title) + '"><span class="hl">' + escapeHtml(x.label) + ' <small>' + escapeHtml(x.title) + '</small></span>' +
      '<span class="track"><span class="fillb g3" style="width:' + w + '%"></span></span>' +
      '<span class="hv">' + plural(x.list.length, 'astuce', 'astuces') + ' · ' + (r.length ? pct(n[2], r.length) + ' sues' : 'pas de réponse') + '</span></div>';
  }).join('') + '</div>' : '<p class="sub">Aucune astuce pour l\'instant.</p>') +
    '<p class="sub">Barre : part des réponses 🟢 sur ' + WINDOW + ' jours.</p></div>';

  // 4. Par paquet (matière, puis chapitres)
  const line = (cls, name, list) => {
    const r = rowsOf(list);
    return '<div class="as-st-row ' + cls + '"><span class="as-st-name">' + escapeHtml(name) + '</span>' +
      '<span>' + list.length + '</span><span>' + successOf(r) + '</span><span>' + meanFrag(list) + '</span></div>';
  };
  const ms = matieres();
  const none = items.filter((a) => !paquetOf(a));
  let pq = '';
  ms.forEach((m) => {
    const ids = new Set(m.chapitres.map((p) => p.id));
    pq += line('mat', m.nom, items.filter((a) => ids.has(a.paquet_id)));
    m.chapitres.forEach((p) => { pq += line('chap', p.nom, items.filter((a) => a.paquet_id === p.id)); });
  });
  if (none.length) pq += line('mat', 'Sans paquet', none);
  html += '<div class="panel"><h2>Par paquet</h2>' + (pq
    ? '<div class="as-st-table"><div class="as-st-row head"><span>Paquet</span><span>Astuces</span><span>Sues (' + WINDOW + ' j)</span><span>Fragilité</span></div>' + pq + '</div>'
    : '<p class="sub">Aucun paquet pour l\'instant.</p>') +
    '<p class="sub">Fragilité moyenne des astuces révisables, de 0 % (solide) à 100 % (fragile), comme dans « Avant l\'épreuve ».</p></div>';

  // 5. Les plus ratées
  const worst = items.map((a) => ({ a, red: (byAstuce.get(a.id) || []).filter((r) => r.note === 1).length }))
    .filter((x) => x.red > 0).sort((x, y) => y.red - x.red).slice(0, 10);
  html += '<div class="panel"><h2>Astuces les plus ratées</h2>' + (worst.length
    ? '<p class="sub">Sur ' + WINDOW + ' jours. Touche une astuce pour la reformuler ou la compléter.</p><ul class="as-list" id="asStatsWorst">' +
      worst.map((x) => '<li><button type="button" class="as-item" data-open="' + escapeHtml(x.a.id) + '">' +
        '<span class="as-where">' + x.red + ' 🔴 · ' + escapeHtml(paquetLabel(paquetOf(x.a))) + '</span>' +
        '<span class="as-trig">' + textHtml(x.a.declencheur) + '</span></button></li>').join('') + '</ul>'
    : '<p class="sub">Aucune astuce ratée sur ' + WINDOW + ' jours.</p>') + '</div>';

  const body = $('asStatsBody');
  body.innerHTML = html;
  typeset(body);
}

export function bindAstucesStats() {
  // Fiche d'une astuce (js/astuces.js écoute « astuce-open ») ; « Retour » ramène aux statistiques.
  $('asStatsBody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-open]');
    if (b) document.dispatchEvent(new CustomEvent('astuce-open', { detail: b.dataset.open }));
  });
}
