// Onglet Astuces : préparation du « Test complet » et du mode « Avant l'épreuve ».
//  - Test complet : toutes les astuces des paquets choisis (dues ou non), éventuellement seulement les favoris ou
//    certains types d'erreur, dans un ordre aléatoire.
//  - Avant l'épreuve : les favoris des paquets choisis, plus les astuces les plus fragiles (fragility(), js/astuces-data.js).
// Les astuces « à compléter » ne sont jamais proposées. Aucune de ces sessions ne change la planification.
import { $, escapeHtml, textHtml, typeset, setStatus, plural, showView, route } from './ui.js?v=20261206000722';
import {
  ast, matieres, paquetOf, TYPES_ERREUR, loadHistory, notesByAstuce, fragility,
} from './astuces-data.js?v=20261206000722';
import { startAstucesSession, shuffle } from './astuces-revision.js?v=20261206000722';

const NONE = 'none'; // case « Sans paquet »
let mode = 'test';
const sel = new Set();       // paquets cochés (ids, et NONE)
const types = new Set();     // types d'erreur choisis (vide : tous)
let favOnly = false;
let count = 20;              // test : 10, 20 ou 0 (toutes)
let fragCount = 15;          // épreuve : astuces fragiles en plus des favoris

const usable = (a) => !a.a_completer;
const inSel = (a) => { const p = paquetOf(a); return sel.has(p ? p.id : NONE); };

// filtre : filtre de paquet de la liste ('', 'none', 'm:<matière>', 'p:<id>') pour pré-cocher la sélection.
export function openModeSetup(m, filtre = '') {
  mode = m;
  sel.clear();
  const all = ast.paquets.map((p) => p.id).concat(NONE);
  if (!filtre) all.forEach((id) => sel.add(id));
  else if (filtre === 'none') sel.add(NONE);
  else if (filtre.startsWith('m:')) ast.paquets.filter((p) => p.matiere === filtre.slice(2)).forEach((p) => sel.add(p.id));
  else if (filtre.startsWith('p:')) sel.add(filtre.slice(2));
  $('asmTitle').textContent = m === 'test' ? 'Test complet' : 'Avant l\'épreuve';
  $('asmIntro').textContent = m === 'test'
    ? 'Toutes les astuces des paquets choisis, dues ou non, dans un ordre aléatoire. Ta planification ne change pas : seules tes réponses sont gardées dans l\'historique.'
    : 'Tes favoris des paquets choisis, plus les astuces les plus fragiles (jamais révisées, ratées récemment, souvent oubliées…). Ta planification ne change pas.';
  $('asmTestOpts').hidden = m !== 'test';
  $('asmEpOpts').hidden = m !== 'epreuve';
  setStatus('asmStatus', '');
  buildPaquets();
  paintOptions();
  showView('asmode');
  render();
  if (m === 'epreuve') {
    setStatus('asmStatus', 'Chargement de l\'historique…');
    loadHistory()
      .then(() => setStatus('asmStatus', ''))
      .catch((e) => {
        setStatus('asmStatus', 'Historique illisible (' + e.message + ') : la fragilité est estimée sans tes dernières notes.', 'error');
      })
      .finally(() => { if (!$('view-asmode').hidden) render(); });
  }
}

// ---------- Paquets à cocher (matière › chapitres, puis « Sans paquet ») ----------
function checkLine(label, n, checked, onChange) {
  const l = document.createElement('label');
  l.className = 'check';
  const b = document.createElement('input');
  b.type = 'checkbox';
  b.checked = checked;
  b.addEventListener('change', () => onChange(b.checked));
  const small = document.createElement('small');
  small.textContent = ' (' + n + ')';
  l.append(b, document.createTextNode(label), small);
  return { label: l, box: b };
}
function buildPaquets() {
  const box = $('asmPaquets');
  box.innerHTML = '';
  const countOf = (pred) => ast.items.filter((a) => usable(a) && pred(paquetOf(a))).length;
  matieres().forEach((m) => {
    const g = document.createElement('div');
    g.className = 'checkgroup';
    const items = document.createElement('div');
    items.className = 'items';
    const boxes = [];
    const sync = () => {
      const n = boxes.filter((b) => b.checked).length;
      all.box.checked = n === boxes.length;
      all.box.indeterminate = n > 0 && n < boxes.length;
    };
    const all = checkLine(m.nom, countOf((p) => p && p.matiere === m.nom), false, (on) => {
      m.chapitres.forEach((p) => { if (on) sel.add(p.id); else sel.delete(p.id); });
      boxes.forEach((b) => { b.checked = on; });
      sync();
      render();
    });
    m.chapitres.forEach((p) => {
      const line = checkLine(p.nom, countOf((x) => x && x.id === p.id), sel.has(p.id), (on) => {
        if (on) sel.add(p.id); else sel.delete(p.id);
        sync();
        render();
      });
      boxes.push(line.box);
      items.appendChild(line.label);
    });
    sync();
    g.append(all.label, items);
    box.appendChild(g);
  });
  const none = ast.items.filter((a) => usable(a) && !paquetOf(a)).length;
  if (none || !ast.paquets.length) {
    const g = document.createElement('div');
    g.className = 'checkgroup';
    g.appendChild(checkLine('Sans paquet', none, sel.has(NONE), (on) => { if (on) sel.add(NONE); else sel.delete(NONE); render(); }).label);
    box.appendChild(g);
  }
}

// ---------- Options ----------
function paintOptions() {
  $('asmFavOnly').checked = favOnly;
  $('asmTypes').querySelectorAll('button').forEach((b) => {
    const on = types.has(b.dataset.type);
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  $('asmCount').querySelectorAll('button').forEach((b) => {
    const on = Number(b.dataset.n) === count;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  $('asmFrag').querySelectorAll('button').forEach((b) => {
    const on = Number(b.dataset.n) === fragCount;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
}

// ---------- Sélection ----------
function testItems() {
  let pool = ast.items.filter((a) => usable(a) && inSel(a));
  if (favOnly) pool = pool.filter((a) => a.favori);
  if (types.size) pool = pool.filter((a) => types.has(a.type_erreur));
  pool = shuffle(pool.slice());
  return { items: count ? pool.slice(0, count) : pool, total: pool.length };
}
function epreuveItems() {
  const pool = ast.items.filter((a) => usable(a) && inSel(a));
  const favs = pool.filter((a) => a.favori);
  const notes = notesByAstuce();
  const ranked = pool.filter((a) => !a.favori)
    .map((a) => ({ a, ...fragility(a, notes.get(a.id) || []) }))
    .sort((x, y) => y.score - x.score)
    .slice(0, fragCount);
  return { favs, ranked, items: favs.concat(ranked.map((r) => r.a)) };
}

function render() {
  const list = $('asmFragList');
  if (mode === 'test') {
    const { items, total } = testItems();
    $('asmSummary').textContent = !sel.size ? 'Coche au moins un paquet.'
      : total ? plural(items.length, 'astuce', 'astuces') + (items.length < total ? ' tirées au hasard sur ' + total : '') + ' dans ce test.'
      : 'Aucune astuce dans cette sélection.';
    list.innerHTML = '';
    $('asmStart').disabled = !items.length;
    return;
  }
  const { favs, ranked, items } = epreuveItems();
  $('asmSummary').textContent = !sel.size ? 'Coche au moins un paquet.'
    : items.length ? plural(favs.length, 'favori', 'favoris') + ' + ' + plural(ranked.length, 'astuce fragile', 'astuces fragiles') + ' = ' + plural(items.length, 'astuce', 'astuces') + '.'
    : 'Aucune astuce dans cette sélection.';
  list.innerHTML = ranked.map((r) => '<li><span class="as-where">' + escapeHtml(r.reason) + ' · fragilité ' + Math.round(r.score * 100) + ' %</span>' +
    '<span class="as-trig">' + textHtml(r.a.declencheur) + '</span></li>').join('');
  typeset(list);
  $('asmStart').disabled = !items.length;
}

function start() {
  if (mode === 'test') {
    startAstucesSession(testItems().items, { mode: 'test', label: 'Test complet' });
  } else {
    startAstucesSession(shuffle(epreuveItems().items), { mode: 'epreuve', label: 'Avant l\'épreuve' });
  }
}

export function bindAstucesTest() {
  $('asmTypes').innerHTML = TYPES_ERREUR.map(([code, sigle, nom]) =>
    '<button type="button" data-type="' + code + '" title="' + escapeHtml(nom) + '">' + escapeHtml(sigle) + '</button>').join('');
  $('asmTypes').addEventListener('click', (e) => {
    const b = e.target.closest('[data-type]');
    if (!b) return;
    if (types.has(b.dataset.type)) types.delete(b.dataset.type); else types.add(b.dataset.type);
    paintOptions();
    render();
  });
  $('asmFavOnly').addEventListener('change', () => { favOnly = $('asmFavOnly').checked; render(); });
  $('asmCount').addEventListener('click', (e) => {
    const b = e.target.closest('[data-n]');
    if (b) { count = Number(b.dataset.n); paintOptions(); render(); }
  });
  $('asmFrag').addEventListener('click', (e) => {
    const b = e.target.closest('[data-n]');
    if (b) { fragCount = Number(b.dataset.n); paintOptions(); render(); }
  });
  $('asmBack').addEventListener('click', () => route());
  $('asmStart').addEventListener('click', start);
}
