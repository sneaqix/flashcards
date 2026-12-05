// Onglet Astuces : liste, filtres, gestion des paquets, formulaire avec aperçu et ajout rapide.
// Réservé aux comptes Supabase dont profiles.features contient astuces = true (state.astucesOn, js/account.js).
// Données : js/astuces-data.js ; révision : js/astuces-revision.js.
import { $, state, escapeHtml, textHtml, typeset, toast, setStatus, plural, showView, route, renderFace } from './ui.js?v=20261205231533';
import {
  ast, loadAstuces, matieres, paquetOf, paquetLabel, createPaquet, renamePaquet, renameMatiere, deletePaquet, deleteMatiere,
  saveAstuce, deleteAstuce, setFavori, isDue, isNew, TYPES_ERREUR, typeInfo,
} from './astuces-data.js?v=20261205231533';
import { attachSymbar } from './symbar.js?v=20261205231533';
import { startAstucesReview, bindAstucesReview } from './astuces-revision.js?v=20261205231533';
import { openModeSetup, bindAstucesTest } from './astuces-test.js?v=20261205231533';

const PAGE = 50; // astuces affichées à la fois (MathJax met en forme chacune)
// paquet : '' (tous), 'none' (sans paquet), 'm:<matière>' ou 'p:<id du chapitre>' ; fav : seulement les favoris.
const filters = { paquet: '', type: '', text: '', fav: false };
let shown = PAGE;
let pqEdit = null;  // ligne de la gestion des paquets en cours de modification : { kind: 'mat' | 'pq', key, mode: 'rename' | 'delete' }
let pqBusy = false;
let edit = null;    // astuce ouverte dans le formulaire : { id, initial, busy }
let discardUntil = 0;

// =====================================================================
// Filtres
// =====================================================================
function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}
function inPaquet(a, f = filters.paquet) {
  if (!f) return true;
  const p = paquetOf(a);
  if (f === 'none') return !p;
  if (f.startsWith('m:')) return !!p && p.matiere === f.slice(2);
  if (f.startsWith('p:')) return !!p && p.id === f.slice(2);
  return true;
}
function filterValid(f) {
  if (!f || f === 'none') return true;
  if (f.startsWith('m:')) return ast.paquets.some((p) => p.matiere === f.slice(2));
  if (f.startsWith('p:')) return ast.paquets.some((p) => p.id === f.slice(2));
  return false;
}
function filterLabel(f = filters.paquet) {
  if (!f) return '';
  if (f === 'none') return 'Sans paquet';
  if (f.startsWith('m:')) return f.slice(2);
  return paquetLabel(ast.paquets.find((p) => p.id === f.slice(2)));
}
function filtered() {
  const term = norm(filters.text.trim());
  return ast.items.filter((a) => inPaquet(a)
    && (!filters.fav || a.favori)
    && (!filters.type || a.type_erreur === filters.type)
    && (!term || norm([a.declencheur, a.reflexe, a.exemple].join(' ')).includes(term)));
}

// Menu des paquets. Filtre : tous / matière entière / chapitre / sans paquet. Formulaire : sans paquet / chapitre.
function fillPaquetSelect(sel, forFilter) {
  let html = '<option value="">' + (forFilter ? 'Tous les paquets' : 'Sans paquet') + '</option>';
  matieres().forEach((m) => {
    html += '<optgroup label="' + escapeHtml(m.nom) + '">';
    if (forFilter) html += '<option value="m:' + escapeHtml(m.nom) + '">' + escapeHtml(m.nom) + ' : toute la matière</option>';
    m.chapitres.forEach((p) => { html += '<option value="' + (forFilter ? 'p:' : '') + p.id + '">' + escapeHtml(p.nom) + '</option>'; });
    html += '</optgroup>';
  });
  if (forFilter && ast.paquets.length) html += '<option value="none">Sans paquet</option>';
  sel.innerHTML = html;
}
function fillTypeSelect(sel, forFilter) {
  sel.innerHTML = '<option value="">' + (forFilter ? 'Tous les types d\'erreur' : 'Aucun') + '</option>' +
    TYPES_ERREUR.map(([code, sigle, nom]) => '<option value="' + code + '">' + sigle + ' : ' + nom + '</option>').join('');
}

// =====================================================================
// Onglet : résumé, liste, paquets
// =====================================================================
export function renderAstuces() {
  if (!state.astucesOn) return;
  if (!ast.loaded) {
    $('asList').innerHTML = '';
    $('asMore').hidden = true;
    setStatus('asStatus', 'Chargement des astuces…');
    loadAstuces()
      .then(() => { setStatus('asStatus', ''); if (!$('view-astuces').hidden) renderAstuces(); })
      .catch((e) => setStatus('asStatus', 'Impossible de charger les astuces : ' + e.message, 'error'));
    return;
  }
  if (!filterValid(filters.paquet)) filters.paquet = '';
  fillPaquetSelect($('asPaquet'), true);
  $('asPaquet').value = filters.paquet;
  $('asType').value = filters.type;
  paintFavFilter();
  renderSummary();
  renderList();
  renderPaquets();
}

function renderSummary() {
  const pool = ast.items.filter((a) => inPaquet(a));
  const due = pool.filter((a) => isDue(a));
  const fresh = due.filter(isNew).length;
  const todo = pool.filter((a) => a.a_completer).length;
  $('asDue').textContent = due.length;
  $('asDueLbl').textContent = (due.length > 1 ? 'astuces' : 'astuce') + ' à revoir aujourd\'hui';
  const parts = [];
  if (filters.paquet) parts.push(filterLabel());
  if (due.length) parts.push((due.length - fresh) + ' déjà vue' + (due.length - fresh > 1 ? 's' : '') + ' · ' + plural(fresh, 'nouvelle', 'nouvelles'));
  if (todo) parts.push(plural(todo, 'à compléter, pas encore révisée', 'à compléter, pas encore révisées'));
  $('asDueDetail').textContent = parts.join(' · ');
  $('asStart').disabled = !due.length;
}

function itemHtml(a) {
  const t = typeInfo(a.type_erreur);
  const badges = (a.a_completer ? '<span class="badge as-b-todo">À compléter</span>' : '') +
    (t ? '<span class="badge as-b-type" title="' + escapeHtml(t.nom) + '">' + escapeHtml(t.sigle) + '</span>' : '') +
    (isDue(a) && !isNew(a) ? '<span class="badge as-b-due">À revoir</span>' : '');
  return '<li class="as-li"><button type="button" class="as-item" data-id="' + escapeHtml(a.id) + '">' +
    '<span class="as-where">' + escapeHtml(paquetLabel(paquetOf(a))) + '</span>' +
    '<span class="as-trig">' + textHtml(a.declencheur) + '</span>' +
    (a.reflexe ? '<span class="as-refl">' + textHtml(a.reflexe) + '</span>' : '') +
    (badges ? '<span class="as-badges">' + badges + '</span>' : '') +
    '</button>' + starHtml(a) + '</li>';
}
// Étoile des favoris : bouton à part, à côté de la fiche.
function starHtml(a) {
  return '<button type="button" class="as-star' + (a.favori ? ' on' : '') + '" data-fav="' + escapeHtml(a.id) + '" aria-pressed="' + !!a.favori + '"' +
    ' aria-label="' + (a.favori ? 'Retirer des favoris' : 'Ajouter aux favoris') + '">' + (a.favori ? '★' : '☆') + '</button>';
}
function paintFavFilter() {
  const b = $('asFavFilter');
  b.classList.toggle('on', filters.fav);
  b.setAttribute('aria-pressed', String(filters.fav));
}
async function toggleStar(btn) {
  const a = ast.items.find((x) => x.id === btn.dataset.fav);
  if (!a || btn.disabled) return;
  const on = !a.favori;
  btn.disabled = true;
  btn.outerHTML = starHtml({ ...a, favori: on }); // affiché tout de suite
  try {
    await setFavori(a, on);
  } catch (e) {
    toast('Favori non enregistré : ' + e.message);
  }
  renderList();
}

function renderList() {
  const list = filtered();
  const ul = $('asList');
  $('asCount').textContent = ast.items.length
    ? plural(list.length, 'astuce', 'astuces') + (list.length !== ast.items.length ? ' sur ' + ast.items.length : '')
    : '';
  if (!ast.items.length) {
    ul.innerHTML = '<li class="as-empty">Aucune astuce pour l\'instant. Ajoute la première avec « + Nouvelle astuce ».</li>';
  } else if (!list.length) {
    ul.innerHTML = '<li class="as-empty">Aucune astuce ne correspond à ces filtres.</li>';
  } else {
    ul.innerHTML = list.slice(0, shown).map(itemHtml).join('');
  }
  $('asMore').hidden = list.length <= shown;
  typeset(ul);
}

// ---------- Gestion des paquets ----------
function pqRowHtml(kind, key, name, n) {
  const editing = pqEdit && pqEdit.kind === kind && pqEdit.key === key;
  const k = ' data-kind="' + kind + '" data-key="' + escapeHtml(key) + '"';
  const label = kind === 'mat' ? 'la matière' : 'le chapitre';
  if (editing && pqEdit.mode === 'rename') {
    return '<form class="as-pq-row as-pq-rename"' + k + '>' +
      '<input type="text" value="' + escapeHtml(name) + '" aria-label="Nouveau nom de ' + label + '" required>' +
      '<button class="primary small" type="submit">OK</button>' +
      '<button class="ghost small" type="button" data-act="cancel">Annuler</button></form>';
  }
  let html = '<div class="as-pq-row' + (kind === 'mat' ? ' mat' : '') + '"' + k + '>' +
    '<span class="as-pq-name">' + escapeHtml(name) + ' <small>' + n + '</small></span>' +
    '<button class="ghost small" type="button" data-act="rename" aria-label="Renommer ' + label + ' ' + escapeHtml(name) + '">Renommer</button>' +
    '<button class="ghost small" type="button" data-act="delete" aria-label="Supprimer ' + label + ' ' + escapeHtml(name) + '">Supprimer</button></div>';
  if (editing && pqEdit.mode === 'delete') {
    const what = kind === 'mat' ? 'la matière « ' + name + ' » et tous ses chapitres' : 'le chapitre « ' + name + ' »';
    const after = n ? ' ' + plural(n, 'astuce passera', 'astuces passeront') + ' en « sans paquet » : elles ne sont pas supprimées.' : '';
    html += '<div class="confirm-inline danger"' + k + '><p>Supprimer ' + escapeHtml(what) + ' ?' + after + '</p>' +
      '<div class="row"><button class="again small" type="button" data-act="confirm">Oui, supprimer</button>' +
      '<button class="ghost small" type="button" data-act="cancel">Annuler</button></div></div>';
  }
  return html;
}

function renderPaquets() {
  const ms = matieres();
  const countIn = (pred) => ast.items.filter((a) => pred(paquetOf(a))).length;
  $('asPqList').innerHTML = ms.length
    ? ms.map((m) => '<div class="as-pq-mat">' +
        pqRowHtml('mat', m.nom, m.nom, countIn((p) => p && p.matiere === m.nom)) +
        '<ul class="as-pq-list">' + m.chapitres.map((p) => '<li>' + pqRowHtml('pq', p.id, p.nom, countIn((x) => x && x.id === p.id)) + '</li>').join('') + '</ul>' +
        '</div>').join('')
    : '<p class="sub">Aucun paquet pour l\'instant : crée une matière et son premier chapitre ci-dessous.</p>';
  $('asMatList').innerHTML = ms.map((m) => '<option value="' + escapeHtml(m.nom) + '"></option>').join('');
  const input = $('asPqList').querySelector('.as-pq-rename input');
  if (input) { input.focus(); input.select(); }
}

async function paquetAction(fn, okMsg) {
  if (pqBusy) return;
  pqBusy = true;
  $('asPaquetsBox').classList.add('busy');
  setStatus('asPqStatus', 'Enregistrement…');
  try {
    await fn();
    pqEdit = null;
    setStatus('asPqStatus', okMsg, 'ok');
    renderAstuces();
  } catch (e) {
    setStatus('asPqStatus', e.message, 'error');
  } finally {
    pqBusy = false;
    $('asPaquetsBox').classList.remove('busy');
  }
}

function bindPaquets() {
  const box = $('asPqList');
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || pqBusy) return;
    const row = btn.closest('[data-kind]');
    const { kind, key } = row.dataset;
    const act = btn.dataset.act;
    if (act === 'rename' || act === 'delete') { pqEdit = { kind, key, mode: act }; setStatus('asPqStatus', ''); renderPaquets(); return; }
    if (act === 'cancel') { pqEdit = null; renderPaquets(); return; }
    if (act === 'confirm') {
      paquetAction(() => (kind === 'mat' ? deleteMatiere(key) : deletePaquet(key)), kind === 'mat' ? 'Matière supprimée.' : 'Chapitre supprimé.');
    }
  });
  box.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target.closest('form[data-kind]');
    const { kind, key } = form.dataset;
    const name = form.querySelector('input').value;
    paquetAction(() => (kind === 'mat' ? renameMatiere(key, name) : renamePaquet(key, name)), 'Nom changé.');
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pqEdit) { e.stopPropagation(); pqEdit = null; renderPaquets(); }
  });
  $('asNewPaquet').addEventListener('submit', (e) => {
    e.preventDefault();
    const mat = $('asNewMat').value, nom = $('asNewNom').value;
    paquetAction(async () => { await createPaquet(mat, nom); $('asNewNom').value = ''; }, 'Chapitre ajouté.');
  });
}

// =====================================================================
// Formulaire
// =====================================================================
function readForm() {
  return {
    declencheur: $('asfTrig').value,
    reflexe: $('asfRefl').value,
    exemple: $('asfEx').value,
    paquet_id: $('asfPaquet').value,
    type_erreur: $('asfType').value,
    favori: $('asfFav').checked,
  };
}
const snapshot = () => JSON.stringify(readForm());

// preset : { focus: id du champ à activer } pour « Ajouter et compléter ».
export function openAstuce(id, preset = {}) {
  const a = id ? ast.items.find((x) => x.id === id) : null;
  edit = { id: a ? a.id : null, busy: false };
  $('asfTitle').textContent = a ? 'Modifier l\'astuce' : 'Nouvelle astuce';
  fillPaquetSelect($('asfPaquet'), false);
  $('asfTrig').value = a ? a.declencheur : '';
  $('asfRefl').value = a ? a.reflexe : '';
  $('asfEx').value = a ? a.exemple || '' : '';
  // Nouvelle astuce : rangée dans le chapitre filtré.
  $('asfPaquet').value = a ? a.paquet_id || '' : (filters.paquet.startsWith('p:') ? filters.paquet.slice(2) : '');
  $('asfType').value = a ? a.type_erreur || '' : '';
  $('asfFav').checked = !!(a && a.favori);
  $('asfDelete').hidden = !a;
  $('asfConfirm').hidden = true;
  setStatus('asfStatus', '');
  edit.initial = snapshot();
  discardUntil = 0;
  showView('astuce');
  renderPreview();
  const f = preset.focus ? $(preset.focus) : a ? null : $('asfTrig');
  if (f) f.focus();
}

function renderPreview() {
  renderFace($('aspTrig'), $('asfTrig').value.trim() || '…');
  renderFace($('aspRefl'), $('asfRefl').value.trim() || '…');
  const ex = $('asfEx').value.trim();
  $('aspExBox').hidden = !ex;
  if (ex) renderFace($('aspEx'), ex);
}
let previewTimer;
function updatePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(renderPreview, 250);
}

function setFormBusy(busy) {
  if (edit) edit.busy = busy;
  ['asfSave', 'asfDelete', 'asfDeleteYes', 'asfBack'].forEach((id) => { $(id).disabled = busy; });
}

async function submitForm() {
  if (!edit || edit.busy) return;
  const isEdit = !!edit.id;
  setFormBusy(true);
  setStatus('asfStatus', 'Enregistrement…');
  try {
    await saveAstuce(edit.id, readForm());
    edit = null;
    toast(isEdit ? 'Astuce modifiée.' : 'Astuce ajoutée.');
    route();
  } catch (e) {
    setStatus('asfStatus', e.message, 'error');
  } finally {
    setFormBusy(false);
  }
}

function leaveForm() {
  if (edit && edit.busy) return;
  if (edit && snapshot() !== edit.initial && Date.now() > discardUntil) {
    discardUntil = Date.now() + 4000;
    setStatus('asfStatus', 'Modifications non enregistrées : appuie encore sur Retour pour les abandonner.', 'error');
    return;
  }
  edit = null;
  route();
}

async function removeAstuce() {
  if (!edit || !edit.id || edit.busy) return;
  setFormBusy(true);
  try {
    await deleteAstuce(edit.id);
    edit = null;
    toast('Astuce supprimée.');
    route();
  } catch (e) {
    setStatus('asfStatus', e.message, 'error');
  } finally {
    setFormBusy(false);
  }
}

// =====================================================================
// Ajout rapide : seul le déclencheur est demandé (l'astuce reste « à compléter »).
// =====================================================================
function openQuick() {
  fillPaquetSelect($('asqPaquet'), false);
  $('asqPaquet').value = filters.paquet.startsWith('p:') ? filters.paquet.slice(2) : '';
  $('asqTrig').value = '';
  setStatus('asqStatus', '');
  const dlg = $('asQuick');
  try { dlg.showModal(); } catch (e) { dlg.setAttribute('open', ''); }
  $('asqTrig').focus();
}
function closeQuick() {
  const dlg = $('asQuick');
  if (dlg.close) dlg.close(); else dlg.removeAttribute('open');
}
let quickBusy = false;
async function quickAdd(complete) {
  if (quickBusy) return;
  quickBusy = true;
  ['asqAdd', 'asqMore'].forEach((id) => { $(id).disabled = true; });
  setStatus('asqStatus', 'Enregistrement…');
  try {
    const row = await saveAstuce(null, { declencheur: $('asqTrig').value, paquet_id: $('asqPaquet').value });
    closeQuick();
    if (complete) openAstuce(row.id, { focus: 'asfRefl' });
    else { toast('Astuce ajoutée, à compléter plus tard.'); renderAstuces(); }
  } catch (e) {
    setStatus('asqStatus', e.message, 'error');
  } finally {
    quickBusy = false;
    ['asqAdd', 'asqMore'].forEach((id) => { $(id).disabled = false; });
  }
}

// =====================================================================
export function bindAstuces() {
  fillTypeSelect($('asType'), true);
  fillTypeSelect($('asfType'), false);

  // Liste et filtres
  $('asPaquet').addEventListener('change', () => { filters.paquet = $('asPaquet').value; shown = PAGE; renderSummary(); renderList(); });
  $('asType').addEventListener('change', () => { filters.type = $('asType').value; shown = PAGE; renderList(); });
  let searchTimer;
  $('asSearch').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { filters.text = $('asSearch').value; shown = PAGE; renderList(); }, 200);
  });
  $('asMore').addEventListener('click', () => { shown += PAGE; renderList(); });
  $('asList').addEventListener('click', (e) => {
    const star = e.target.closest('[data-fav]');
    if (star) { toggleStar(star); return; }
    const b = e.target.closest('.as-item');
    if (b) openAstuce(b.dataset.id);
  });
  $('asFavFilter').addEventListener('click', () => { filters.fav = !filters.fav; shown = PAGE; paintFavFilter(); renderList(); });
  $('asTest').addEventListener('click', () => openModeSetup('test', filters.paquet));
  $('asEpreuve').addEventListener('click', () => openModeSetup('epreuve', filters.paquet));
  // Fiche ouverte depuis le bilan d'un test (js/astuces-revision.js).
  document.addEventListener('astuce-open', (e) => openAstuce(e.detail));
  $('asRefresh').addEventListener('click', () => {
    setStatus('asStatus', 'Actualisation…');
    loadAstuces(true)
      .then(() => { setStatus('asStatus', ''); renderAstuces(); })
      .catch((e) => setStatus('asStatus', 'Impossible de charger les astuces : ' + e.message, 'error'));
  });
  $('asStart').addEventListener('click', () => {
    startAstucesReview(ast.items.filter((a) => inPaquet(a) && isDue(a)), filterLabel() || 'Astuces');
  });
  bindPaquets();

  // Formulaire
  attachSymbar($('asfSymbar'), [$('asfTrig'), $('asfRefl'), $('asfEx')]);
  ['asfTrig', 'asfRefl', 'asfEx'].forEach((id) => $(id).addEventListener('input', updatePreview));
  $('asfBack').addEventListener('click', leaveForm);
  $('asfSave').addEventListener('click', submitForm);
  $('asfDelete').addEventListener('click', () => { $('asfConfirm').hidden = false; });
  $('asfDeleteNo').addEventListener('click', () => { $('asfConfirm').hidden = true; });
  $('asfDeleteYes').addEventListener('click', removeAstuce);
  $('view-astuce').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submitForm(); }
  });

  // Ajout rapide
  attachSymbar($('asqSymbar'), [$('asqTrig')]);
  $('asQuickAdd').addEventListener('click', openQuick);
  $('asqCancel').addEventListener('click', closeQuick);
  $('asqAdd').addEventListener('click', () => quickAdd(false));
  $('asqMore').addEventListener('click', () => quickAdd(true));
  $('asqTrig').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); quickAdd(false); }
  });

  bindAstucesReview();
  bindAstucesTest();
}
