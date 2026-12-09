// Onglet Astuces : liste, filtres, gestion des paquets, formulaire avec aperçu et ajout rapide.
// Réservé aux comptes Supabase dont profiles.features contient astuces = true (state.astucesOn, js/account.js).
// Données : js/astuces-data.js ; révision : js/astuces-revision.js.
import { $, state, escapeHtml, textHtml, typeset, toast, setStatus, plural, showView, route, renderFace } from './ui.js?v=20261210000107';
import {
  ast, loadAstuces, matieres, paquetOf, paquetLabel, createPaquet, renamePaquet, renameMatiere, deletePaquet, deleteMatiere,
  saveAstuce, deleteAstuce, setFavori, setPhoto, isDue, isNew, TYPES_ERREUR, typeInfo,
} from './astuces-data.js?v=20261210000107';
import { attachSymbar } from './symbar.js?v=20261210000107';
import { startAstucesReview, bindAstucesReview } from './astuces-revision.js?v=20261210000107';
import { openModeSetup, bindAstucesTest } from './astuces-test.js?v=20261210000107';
import { compressPhoto, photoUrl, uploadPhoto, deletePhotoFile } from './astuces-photo.js?v=20261210000107';
import { openChat } from './astuces-chat.js?v=20261210000107';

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
  paintFilterCount();
  renderSummary();
  renderList();
  renderPaquets();
}

// ---------- Filtres repliables (téléphone) et panneau des paquets ----------
// Sur téléphone, les filtres sont repliés par défaut ; l'état est gardé sur l'appareil.
// À partir de 900 px, ils sont toujours dépliés (css/app.css) et le bouton « Filtres » est masqué.
const LS_FILTRES = 'fc.asFiltres';
function filtersOpen() {
  try { return localStorage.getItem(LS_FILTRES) === '1'; } catch (e) { return false; }
}
function paintFiltersOpen(open) {
  $('asFilters').classList.toggle('collapsed', !open);
  $('asFilterToggle').setAttribute('aria-expanded', String(open));
}
function toggleFilters() {
  const open = $('asFilters').classList.contains('collapsed');
  try { localStorage.setItem(LS_FILTRES, open ? '1' : '0'); } catch (e) { /* indisponible */ }
  paintFiltersOpen(open);
}
function paintFilterCount() {
  const n = (filters.paquet ? 1 : 0) + (filters.type ? 1 : 0) + (filters.fav ? 1 : 0);
  $('asFilterCount').textContent = n;
  $('asFilterCount').hidden = !n;
  $('asFilterToggle').setAttribute('aria-label', 'Filtres' + (n ? ' (' + n + ' actif' + (n > 1 ? 's' : '') + ')' : ''));
}
function togglePaquets() {
  const open = $('asPaquetsBox').hidden;
  $('asPaquetsBox').hidden = !open;
  $('asPqToggle').classList.toggle('on', open);
  $('asPqToggle').setAttribute('aria-expanded', String(open));
  if (open) $('asPaquetsBox').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function renderSummary() {
  const pool = ast.items.filter((a) => inPaquet(a));
  const due = pool.filter((a) => isDue(a));
  const fresh = due.filter(isNew).length;
  const todo = pool.filter((a) => a.a_completer).length;
  $('asDue').textContent = due.length;
  $('asDueLbl').textContent = (due.length > 1 ? 'astuces' : 'astuce') + ' à revoir';
  const parts = [];
  if (filters.paquet) parts.push(filterLabel());
  if (due.length) parts.push((due.length - fresh) + ' déjà vue' + (due.length - fresh > 1 ? 's' : '') + ' · ' + plural(fresh, 'nouvelle', 'nouvelles'));
  if (todo) parts.push(plural(todo, 'à compléter, pas encore révisée', 'à compléter, pas encore révisées'));
  $('asDueDetail').textContent = parts.join(' · ');
  $('asDue').closest('.as-summary').title = parts.join(' · '); // téléphone : la ligne de détail est masquée
  $('asStart').disabled = !due.length;
}

function itemHtml(a) {
  const t = typeInfo(a.type_erreur);
  const badges = (a.a_completer ? '<span class="badge as-b-todo">À compléter</span>' : '') +
    (t ? '<span class="badge as-b-type" title="' + escapeHtml(t.nom) + '">' + escapeHtml(t.sigle) + '</span>' : '') +
    (isDue(a) && !isNew(a) ? '<span class="badge as-b-due">À revoir</span>' : '') +
    (a.photo ? '<span class="badge as-b-photo" title="Avec photo">📷</span>' : '');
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

// preset : valeurs reprises de l'ajout rapide ou d'un brouillon de l'assistant (nouvelle astuce ou modification) :
//   { declencheur, reflexe, exemple, paquet_id, type_erreur, focus: id du champ à activer,
//     onSaved(row) : appelé après l'enregistrement, back() : retour ailleurs que la liste (le chat) }.
// Les valeurs reprises comptent comme des modifications non enregistrées (Retour demande confirmation).
export function openAstuce(id, preset = {}) {
  const a = id ? ast.items.find((x) => x.id === id) : null;
  // photo : chemin enregistré ; newPhoto : photo choisie (compressée), envoyée à l'enregistrement ; removePhoto : à retirer.
  edit = { id: a ? a.id : null, busy: false, photo: a ? a.photo : null, newPhoto: null, newPhotoUrl: null, removePhoto: false,
    onSaved: preset.onSaved || null, back: preset.back || null };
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
  if (preset.declencheur) $('asfTrig').value = preset.declencheur;
  if (preset.reflexe !== undefined) $('asfRefl').value = preset.reflexe || '';
  if (preset.exemple !== undefined) $('asfEx').value = preset.exemple || '';
  if (preset.paquet_id !== undefined) $('asfPaquet').value = preset.paquet_id || '';
  if (preset.type_erreur !== undefined) $('asfType').value = preset.type_erreur || '';
  discardUntil = 0;
  showView('astuce');
  renderPreview();
  paintPhoto();
  const f = preset.focus ? $(preset.focus) : a ? null : $('asfTrig');
  if (f) f.focus();
}

// Aperçu LaTeX sous un champ, affiché seulement s'il contient du texte (HTML échappé par renderFace).
function livePreview(fieldId) {
  const text = $(fieldId).value.trim();
  const box = $(fieldId + 'Prev');
  box.hidden = !text;
  if (text) renderFace(box, text); else box.innerHTML = '';
}
function renderPreview() {
  ['asfTrig', 'asfRefl', 'asfEx'].forEach(livePreview);
}
let previewTimer;
function updatePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(renderPreview, 250);
}
let quickTimer;
function updateQuickPreview() {
  clearTimeout(quickTimer);
  quickTimer = setTimeout(() => livePreview('asqTrig'), 250);
}

function setFormBusy(busy) {
  if (edit) edit.busy = busy;
  ['asfSave', 'asfDelete', 'asfDeleteYes', 'asfBack'].forEach((id) => { $(id).disabled = busy; });
}

// ---------- Photo (facultative, une par astuce) ----------
function paintPhoto() {
  const img = $('asfPhotoImg');
  const shown = edit.newPhoto ? edit.newPhotoUrl : edit.removePhoto ? null : edit.photo;
  $('asfPhotoPrev').hidden = !shown;
  $('asfPhotoDel').hidden = !shown;
  $('asfPhotoPick').textContent = shown ? 'Changer la photo' : 'Ajouter une photo';
  $('asfPhotoInfo').textContent = edit.newPhoto ? 'Photo compressée : ' + Math.round(edit.newPhoto.size / 1024) + ' Ko, envoyée à l\'enregistrement.'
    : edit.removePhoto ? 'La photo sera retirée à l\'enregistrement.' : '';
  img.removeAttribute('src');
  if (!shown) return;
  if (edit.newPhoto) { img.src = edit.newPhotoUrl; return; }
  const path = edit.photo;
  photoUrl(path)
    .then((url) => { if (edit && edit.photo === path && !edit.newPhoto && !edit.removePhoto) img.src = url; })
    .catch((e) => { $('asfPhotoInfo').textContent = 'Photo illisible : ' + e.message; });
}
function dropNewPhoto() {
  if (edit && edit.newPhotoUrl) URL.revokeObjectURL(edit.newPhotoUrl);
  if (edit) { edit.newPhoto = null; edit.newPhotoUrl = null; }
}
async function pickPhoto() {
  const input = $('asfPhoto');
  const file = input.files && input.files[0];
  input.value = '';
  if (!file || !edit) return;
  $('asfPhotoInfo').textContent = 'Compression…';
  try {
    const blob = await compressPhoto(file);
    if (!edit) return;
    dropNewPhoto();
    edit.newPhoto = blob;
    edit.newPhotoUrl = URL.createObjectURL(blob);
    edit.removePhoto = false;
    paintPhoto();
  } catch (e) {
    $('asfPhotoInfo').textContent = e.message;
  }
}
function removePhotoChoice() {
  if (!edit) return;
  if (edit.newPhoto) dropNewPhoto(); else edit.removePhoto = true;
  paintPhoto();
}
const formDirty = () => !!edit && (snapshot() !== edit.initial || !!edit.newPhoto || (edit.removePhoto && !!edit.photo));

async function submitForm() {
  if (!edit || edit.busy) return;
  const isEdit = !!edit.id;
  setFormBusy(true);
  setStatus('asfStatus', 'Enregistrement…');
  try {
    let row = await saveAstuce(edit.id, readForm());
    // L'astuce existe désormais : un nouvel essai après un échec de la photo ne la recréera pas.
    edit.id = row.id;
    edit.initial = snapshot();
    const old = row.photo;
    if (edit.newPhoto) {
      setStatus('asfStatus', 'Envoi de la photo…');
      let path;
      try {
        path = await uploadPhoto(row.id, edit.newPhoto);
        row = await setPhoto(row, path);
      } catch (e) {
        if (path) deletePhotoFile(path); // envoyée mais pas rattachée à l'astuce
        throw new Error('Astuce enregistrée, mais la photo n\'a pas pu être envoyée : ' + e.message);
      }
      if (old) deletePhotoFile(old);
    } else if (edit.removePhoto && old) {
      await setPhoto(row, null);
      deletePhotoFile(old);
    }
    dropNewPhoto();
    const { onSaved, back } = edit;
    edit = null;
    toast(isEdit ? 'Astuce modifiée.' : 'Astuce ajoutée.');
    if (onSaved) await Promise.resolve(onSaved(row)).catch((err) => toast(err.message));
    if (back) back(); else route();
  } catch (e) {
    setStatus('asfStatus', e.message, 'error');
  } finally {
    setFormBusy(false);
  }
}

function leaveForm() {
  if (edit && edit.busy) return;
  if (formDirty() && Date.now() > discardUntil) {
    discardUntil = Date.now() + 4000;
    setStatus('asfStatus', 'Modifications non enregistrées : appuie encore sur Retour pour les abandonner.', 'error');
    return;
  }
  dropNewPhoto();
  const back = edit && edit.back;
  edit = null;
  if (back) back(); else route();
}

async function removeAstuce() {
  if (!edit || !edit.id || edit.busy) return;
  setFormBusy(true);
  try {
    const a = ast.items.find((x) => x.id === edit.id);
    await deleteAstuce(edit.id);
    if (a && a.photo) deletePhotoFile(a.photo);
    dropNewPhoto();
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
  livePreview('asqTrig');
  setStatus('asqStatus', '');
  const dlg = $('asQuick');
  try { dlg.showModal(); } catch (e) { dlg.setAttribute('open', ''); }
  $('asqTrig').focus();
}
function closeQuick() {
  const dlg = $('asQuick');
  if (dlg.close) dlg.close(); else dlg.removeAttribute('open');
}
// Formulaire complet sans rien enregistrer : on peut remplir tous les champs, dans l'ordre qu'on veut.
// Ce qui a été tapé dans l'ajout rapide (déclencheur, paquet) est repris.
function openFullForm() {
  const declencheur = $('asqTrig').value;
  const paquet_id = $('asqPaquet').value;
  closeQuick();
  openAstuce(null, { declencheur, paquet_id, focus: declencheur.trim() ? 'asfRefl' : 'asfTrig' });
}
let quickBusy = false;
async function quickAdd() {
  if (quickBusy) return;
  quickBusy = true;
  ['asqAdd', 'asqMore'].forEach((id) => { $(id).disabled = true; });
  setStatus('asqStatus', 'Enregistrement…');
  try {
    const row = await saveAstuce(null, { declencheur: $('asqTrig').value, paquet_id: $('asqPaquet').value });
    closeQuick();
    toast(row.a_completer ? 'Astuce ajoutée, à compléter plus tard.' : 'Astuce ajoutée.');
    renderAstuces();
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
  $('asPaquet').addEventListener('change', () => { filters.paquet = $('asPaquet').value; shown = PAGE; paintFilterCount(); renderSummary(); renderList(); });
  $('asType').addEventListener('change', () => { filters.type = $('asType').value; shown = PAGE; paintFilterCount(); renderList(); });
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
  $('asFavFilter').addEventListener('click', () => { filters.fav = !filters.fav; shown = PAGE; paintFavFilter(); paintFilterCount(); renderList(); });
  paintFiltersOpen(filtersOpen());
  $('asFilterToggle').addEventListener('click', toggleFilters);
  $('asPqToggle').addEventListener('click', togglePaquets);
  $('asChat').addEventListener('click', () => openChat());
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
  $('asfPhoto').addEventListener('change', pickPhoto);
  $('asfPhotoDel').addEventListener('click', removePhotoChoice);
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
  $('asqTrig').addEventListener('input', updateQuickPreview);
  $('asQuickAdd').addEventListener('click', openQuick);
  $('asqCancel').addEventListener('click', closeQuick);
  $('asqAdd').addEventListener('click', quickAdd);
  $('asqMore').addEventListener('click', openFullForm);
  $('asqTrig').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); quickAdd(); }
  });

  bindAstucesReview();
  bindAstucesTest();
}
