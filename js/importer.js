// Import d'un cours en PDF : le PDF est envoyé au serveur de la classe, où Claude génère les cartes
// (file d'attente dans la table pdf_jobs, voir server/pdf-worker.py). Le statut est suivi en direct ;
// les cartes générées sont ensuite relues ici avant d'être ajoutées à un chapitre.
import {
  $, state, escapeHtml, typeset, toast, setStatus, plural, newId, showView,
  faceContent, route, canSync, canGenerate, fileToBase64,
} from './ui.js?v=20261206010016';
import { updateChapterFile, createChapterFile } from './sync.js?v=20261206010016';
import { addDocument } from './classeur.js?v=20261206010016';
import { showChapterCards } from './editor.js?v=20261206010016';
import { rankedDecks, rankOptions, setDeckRank } from './deckrank.js?v=20261206010016';
import * as S from './store.js?v=20261206010016';

const MAX_MB = 20;
const TYPES = ['classique', 'qcm', 'trou', 'saisie'];
const FOCUS = ['definitions', 'formules', 'methodes', 'pieges'];
const TYPE_NAMES = { classique: 'Classique', qcm: 'QCM', trou: 'Texte à trous', saisie: 'Réponse à taper' };

let pdfFile = null;
// Relecture : { titre, fileName, mat, dest, newName, chap, docId, jobId, pdfPath, cards: [{ keep, card }] }
let draft = null;
let job = null;           // demande en attente ou en cours sur le serveur (ligne de pdf_jobs)
let stopWatch = null;     // arrête le suivi en direct
let pollTimer = null;
let sending = false;      // envoi du PDF en cours
let quotaLeft = null;     // envois restants aujourd'hui (999 : illimité)
let importDocId = null;   // document du classeur utilisé pour l'import (déjà rangé)
let rankChoice = null;    // rang choisi pour le paquet (null : rang actuel du paquet, ou sans priorité s'il est nouveau)

// ---------- Conservation sur l'appareil ----------
// La relecture en cours est gardée dans le stockage local (les modifications de l'élève avec).
const LS_DRAFT = 'fc.importDraft';
function saveDraft() {
  try {
    if (draft) localStorage.setItem(LS_DRAFT, JSON.stringify(draft));
    else localStorage.removeItem(LS_DRAFT);
  } catch (e) { /* stockage indisponible ou plein */ }
  updateImportBanner();
}
function loadDraft() {
  try { return JSON.parse(localStorage.getItem(LS_DRAFT)) || null; } catch (e) { return null; }
}
let draftTimer;
function saveDraftSoon() { clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 400); }

// ---------- Conversion des cartes générées ----------
// Répare les commandes LaTeX abîmées quand un antislash n'a pas été doublé dans le JSON :
// « \frac » devient un saut de page + « rac », « \theta » une tabulation + « heta », etc.
function repairLatex(text) {
  return String(text || '')
    .replace(/\f/g, '\\f')
    .replace(/\u0008/g, '\\b')
    .replace(/\t(?=[a-zA-Z])/g, '\\t')
    .replace(/\r(?=[a-zA-Z])/g, '\\r')
    .replace(/\n(?=(?:eq|abla|ot|ewline|mid|subseteq|exists|parallel|eg|olimits|ormalsize)(?![a-zA-Z]))/g, '\\n');
}

// Convertit une carte générée ({ type, question, reponse, attendu, mauvaises_reponses }) au format des chapitres.
function toDeckCard(g, id) {
  const q = repairLatex(g.question).trim();
  const r = repairLatex(g.reponse).trim();
  const attendu = repairLatex(g.attendu).trim();
  const card = { id, q, r };
  if (g.type === 'qcm') {
    const wrong = (g.mauvaises_reponses || []).map((x) => repairLatex(x).trim()).filter((x) => x && x !== attendu);
    card.mode = 'qcm';
    if (attendu) card.attendu = attendu;
    if (wrong.length) card.choix = wrong.slice(0, 5);
  } else if (g.type === 'trou' && /\{\{.+?\}\}/.test(q)) {
    card.mode = 'trou';
  } else if (g.type === 'saisie' && attendu) {
    card.mode = 'saisie';
    card.attendu = attendu;
  } else if (attendu) {
    card.attendu = attendu;
  }
  if (!card.r && card.mode !== 'trou') card.r = attendu || '';
  return card;
}

// Bandeau de l'onglet Cartes quand une relecture ou une génération attend.
export function updateImportBanner() {
  const box = $('impPending');
  if (!box) return;
  if (draft) {
    const kept = draft.cards.filter((c) => c.keep).length;
    $('impPendingText').textContent = 'Relecture en attente : ' + plural(draft.cards.length, 'carte générée', 'cartes générées') + ' depuis « ' + draft.fileName + ' » (' + kept + ' gardée' + (kept > 1 ? 's' : '') + ').';
    box.hidden = false;
  } else if (job) {
    $('impPendingText').textContent = (job.statut === 'en_cours' ? 'Génération en cours' : 'Génération en attente') + ' depuis « ' + job.nom_fichier + ' ».';
    box.hidden = false;
  } else {
    box.hidden = true;
  }
}

// Ouvre l'import avec un document du classeur déjà choisi.
export function openImportWithDoc(doc, file) {
  openImport();
  if (draft || job) { toast('Termine d\'abord l\'import en cours.'); return; }
  pdfFile = file;
  importDocId = doc.id;
  $('impFileName').textContent = doc.nom + ' (classeur)';
  $('impPick').textContent = 'Changer de PDF';
  $('impKeepBox').hidden = true;
  const ch = state.byId.get(doc.chapId);
  if (ch) {
    $('impMat').value = ch.matiere;
    fillChapters();
    $('impDestOld').checked = true;
    $('impChap').value = ch.id;
    updateDest();
  }
  setStatus('impStatus', '');
  updateGenerate();
}

export function openImport() {
  history.replaceState(null, '', '#cartes');
  state.editReturn = null;
  renderImport();
  showView('import');
}

// Clic sur la notification « cartes créées » ou « échec de la génération » (adresse #import) :
// on relit le statut (la connexion en direct a pu être coupée), puis on ouvre la relecture.
export async function openFromNotification() {
  if (state.session || state.assoc || !canGenerate()) return;
  if (job) await refreshJob();
  else if (!draft) await restoreImport();
  openImport();
}

function fillMatieres() {
  const sel = $('impMat');
  const prev = sel.value;
  sel.innerHTML = state.matieres.map((m) => '<option value="' + escapeHtml(m.id) + '">' + escapeHtml(m.nom) + '</option>').join('');
  if (prev && state.matieres.some((m) => m.id === prev)) sel.value = prev;
  fillChapters();
}
function fillChapters() {
  const mat = $('impMat').value;
  const chaps = state.chapters.filter((c) => c.matiere === mat);
  $('impChap').innerHTML = chaps.map((c) => '<option value="' + escapeHtml(c.id) + '">' + escapeHtml(c.nom) + ' (' + c.cartes.length + ')</option>').join('');
  $('impDestOld').disabled = !chaps.length;
  if (!chaps.length) $('impDestNew').checked = true;
  updateDest();
}
function updateDest() {
  const isNew = $('impDestNew').checked;
  $('impNewBox').hidden = !isNew;
  $('impChapBox').hidden = isNew;
  fillRank();
}
// « Rang de ce paquet : sans priorité / 1er / 2e / … » : par défaut, le rang actuel du paquet choisi.
function fillRank() {
  const mat = $('impMat').value;
  const ranked = rankedDecks(mat).map((c) => c.id);
  const chap = $('impDestNew').checked ? null : $('impChap').value;
  const cur = chap ? ranked.indexOf(chap) + 1 : 0;
  const max = cur ? ranked.length : ranked.length + 1;
  const want = rankChoice == null ? cur : Math.max(0, Math.min(max, rankChoice));
  $('impRank').innerHTML = rankOptions(max, want);
}

function renderImport() {
  $('impLocked').hidden = canGenerate();
  $('impLockedText').textContent = 'Pour générer des cartes, connecte-toi à ton compte (onglet Réglages).';
  $('impKeepBox').hidden = !!importDocId;
  fillMatieres();
  if (draft) restoreDest();
  showStep(draft ? 'review' : job ? 'wait' : 'setup');
  if (draft) renderReview();
  if (job) renderWait();
  updateGenerate();
  refreshQuota();
}

// Remet les choix de destination enregistrés avec la relecture.
function restoreDest() {
  if (draft.mat && state.matieres.some((m) => m.id === draft.mat)) { $('impMat').value = draft.mat; fillChapters(); }
  if (draft.dest === 'old' && !$('impDestOld').disabled) $('impDestOld').checked = true; else $('impDestNew').checked = true;
  if (draft.chap && state.byId.has(draft.chap)) $('impChap').value = draft.chap;
  $('impNewName').value = draft.newName || draft.titre || '';
  rankChoice = Number.isInteger(draft.rank) ? draft.rank : null;
  updateDest();
}
function rememberDest() {
  if (!draft) return;
  draft.mat = $('impMat').value;
  draft.dest = $('impDestNew').checked ? 'new' : 'old';
  draft.newName = $('impNewName').value;
  draft.chap = $('impChap').value;
  draft.rank = rankChoice;
  saveDraftSoon();
}

function showStep(step) {
  $('impSetup').hidden = step !== 'setup';
  $('impSetup2').hidden = step !== 'setup';
  $('impDest').hidden = step === 'wait';
  $('impWait').hidden = step !== 'wait';
  $('impReview').hidden = step !== 'review';
}

function selected(prefix, list) {
  return list.filter((x) => $(prefix + x).checked);
}
function updateGenerate() {
  const ok = pdfFile && canGenerate() && !sending && !job && quotaLeft !== 0 && selected('impT-', TYPES).length && selected('impF-', FOCUS).length;
  $('impGo').disabled = !ok;
}

// Envois restants aujourd'hui (le quota est vérifié par Supabase ; ceci ne sert qu'à l'affichage).
async function refreshQuota() {
  if (!canGenerate()) { $('impQuota').textContent = ''; return; }
  try {
    quotaLeft = await state.gh.rpc('pdf_quota_restant');
    $('impQuota').textContent = quotaLeft >= 999 ? 'Envois illimités pour ton compte.'
      : quotaLeft ? 'Il te reste ' + plural(quotaLeft, 'envoi', 'envois') + ' aujourd\'hui (3 par jour).'
      : 'Tu as utilisé tes 3 envois du jour : réessaie demain.';
  } catch (e) {
    quotaLeft = null;
    $('impQuota').textContent = '';
  }
  updateGenerate();
}

function pickPdf(input) {
  const f = input.files && input.files[0];
  input.value = '';
  if (!f) return;
  if (f.type !== 'application/pdf' && !/\.pdf$/i.test(f.name)) { setStatus('impStatus', 'Choisis un fichier PDF.', 'error'); return; }
  if (f.size > MAX_MB * 1024 * 1024) { setStatus('impStatus', 'Ce PDF dépasse ' + MAX_MB + ' Mo : découpe-le en plusieurs parties.', 'error'); return; }
  pdfFile = f;
  importDocId = null;
  $('impKeepBox').hidden = false;
  $('impFileName').textContent = f.name + ' · ' + (f.size / 1048576).toFixed(1).replace('.', ',') + ' Mo';
  $('impPick').textContent = 'Changer de PDF';
  setStatus('impStatus', '');
  updateGenerate();
}

// ---------- Envoi au serveur et suivi de la demande ----------
async function generate() {
  if (!pdfFile || sending || job || !canGenerate()) return;
  sending = true;
  updateGenerate();
  const file = pdfFile;
  const mat = state.matieres.find((m) => m.id === $('impMat').value);
  setStatus('impStatus', 'Envoi du PDF…');
  try {
    const path = await state.gh.uploadImportPdf(new Blob([file], { type: 'application/pdf' }));
    let id;
    try {
      id = await state.gh.rpc('request_pdf_job', {
        p_fichier: path,
        p_nom: file.name,
        p_options: {
          count: Number($('impCount').value) || 0,
          types: selected('impT-', TYPES),
          focus: selected('impF-', FOCUS),
          matiere: mat ? mat.nom : '',
          consignes: $('impConsignes').value.trim().slice(0, 1500),
        },
        p_destination: {
          mat: $('impMat').value,
          dest: $('impDestNew').checked ? 'new' : 'old',
          newName: $('impNewName').value.trim().slice(0, 100),
          chap: $('impChap').value,
          // Nom du paquet, pour la notification « cartes créées dans le paquet … » envoyée par le serveur.
          chapNom: ($('impDestNew').checked ? '' : ((state.byId.get($('impChap').value) || {}).nom || '')).slice(0, 100),
          docId: importDocId,
          rang: Number($('impRank').value) || 0,
        },
        p_garder_pdf: !importDocId && $('impKeep').checked,
      });
    } catch (e) {
      state.gh.deleteImportPdf(path); // demande refusée : le PDF envoyé ne sert à rien
      throw e;
    }
    pdfFile = null;
    importDocId = null;
    resetSetup();
    follow({ id, statut: 'en_attente', nom_fichier: file.name, fichier: path });
  } catch (e) {
    setStatus('impStatus', 'Échec de l\'envoi : ' + e.message, 'error');
  } finally {
    sending = false;
    updateGenerate();
    refreshQuota();
  }
}

// Suit une demande : en direct (Realtime) et, par sécurité, toutes les 30 secondes.
function follow(j) {
  stopFollow();
  job = j;
  if (!$('view-import').hidden) { showStep('wait'); renderWait(); }
  updateImportBanner();
  stopWatch = state.gh.watchJob(j.id, refreshJob);
  pollTimer = setInterval(refreshJob, 30000);
}
function stopFollow() {
  if (stopWatch) stopWatch();
  stopWatch = null;
  clearInterval(pollTimer);
  pollTimer = null;
}

let refreshing = false;
async function refreshJob() {
  if (!job || refreshing) return;
  refreshing = true;
  try {
    const j = await state.gh.getJob(job.id);
    if (!j) { stopFollow(); job = null; showStep('setup'); return; }
    if (j.statut === 'terminé') { stopFollow(); job = null; jobDone(j); return; }
    if (j.statut === 'erreur') { stopFollow(); job = null; jobFailed(j); return; }
    j.position = j.statut === 'en_attente' ? await state.gh.rpc('pdf_queue_position', { p_id: j.id }).catch(() => null) : null;
    job = j;
    renderWait();
  } catch (e) {
    console.warn('Suivi de la demande impossible', e);
  } finally {
    refreshing = false;
    updateImportBanner();
  }
}

function renderWait() {
  if (!job) return;
  const waiting = job.statut === 'en_attente';
  $('impWaitTitle').textContent = waiting ? 'En attente' : 'Génération en cours';
  let text;
  if (waiting) {
    text = job.position ? 'Ta demande est dans la file : ' + plural(job.position, 'demande de la classe passe', 'demandes de la classe passent') + ' avant la tienne. '
      : 'Ta demande va commencer. ';
  } else {
    text = 'Claude lit « ' + job.nom_fichier + ' » et prépare les cartes en vérifiant chaque formule. Cela prend en général de 1 à 5 minutes selon la longueur du cours. ';
  }
  $('impWaitText').textContent = text + 'Tu peux quitter la page ou fermer l\'appli : les cartes t\'attendront ici.';
  $('impCancel').hidden = !waiting;
}

// Cartes générées : préparation de la relecture.
function jobDone(j) {
  const res = j.resultat || { cartes: [] };
  const d = j.destination || {};
  const titre = String(res.titre || '').trim();
  const cards = (res.cartes || []).map((g) => toDeckCard(g, newId())).filter((c) => c.q);
  draft = {
    titre, fileName: j.nom_fichier, mat: d.mat, dest: d.dest, chap: d.chap,
    newName: d.newName || titre, docId: d.docId || null, rank: Number.isInteger(d.rang) ? d.rang : null,
    jobId: j.id, pdfPath: j.garder_pdf ? j.fichier : null,
    cards: cards.map((card) => ({ keep: true, card })),
  };
  saveDraft();
  if (!$('view-import').hidden) {
    restoreDest();
    showStep('review');
    renderReview();
  } else {
    toast(plural(cards.length, 'carte générée', 'cartes générées') + ' depuis « ' + j.nom_fichier + ' » : ouvre l\'import pour les relire.');
  }
}

function jobFailed(j) {
  const msg = 'La génération depuis « ' + j.nom_fichier + ' » a échoué : ' + (j.erreur || 'erreur inconnue');
  state.gh.rpc('close_pdf_job', { p_id: j.id }).catch(() => {});
  showStep('setup');
  setStatus('impStatus', msg, 'error');
  if ($('view-import').hidden) toast(msg);
  updateGenerate();
}

async function cancelJob() {
  if (!job) return;
  $('impCancel').disabled = true;
  try {
    const ok = await state.gh.rpc('cancel_pdf_job', { p_id: job.id });
    if (!ok) { toast('La génération a déjà commencé : elle ne peut plus être annulée.'); refreshJob(); return; }
    if (job.fichier) state.gh.deleteImportPdf(job.fichier);
    stopFollow();
    job = null;
    showStep('setup');
    setStatus('impStatus', 'Demande annulée.');
    updateImportBanner();
    updateGenerate();
  } catch (e) {
    toast('Annulation impossible : ' + e.message);
  } finally {
    $('impCancel').disabled = false;
  }
}

// À l'ouverture de l'appli : reprend une relecture, ou une demande envoyée depuis cet appareil ou un autre.
export async function restoreImport() {
  draft = loadDraft();
  updateImportBanner();
  if ($('importBtn')) $('importBtn').hidden = !canGenerate();
  if (!canGenerate()) return;
  try {
    if (draft && draft.jobId) {
      const j = await state.gh.getJob(draft.jobId);
      if (!j || j.relu_at) { draft = null; saveDraft(); } // relue entre-temps sur un autre appareil
    }
    if (draft) return;
    const j = await state.gh.openJob();
    if (!j) return;
    if (j.statut === 'terminé') jobDone(j);
    else if (j.statut === 'erreur') jobFailed(j);
    else follow(j);
  } catch (e) {
    console.warn('Demande de génération non relue', e);
  } finally {
    updateImportBanner();
  }
}

// ---------- Relecture ----------
function cardFromBlock(block, base) {
  const type = block.querySelector('.ir-type').value;
  const q = block.querySelector('.ir-q').value.trim();
  const r = block.querySelector('.ir-r').value.trim();
  const attendu = block.querySelector('.ir-att').value.trim();
  const choix = block.querySelector('.ir-choix').value.split('\n').map((x) => x.trim()).filter(Boolean);
  const card = { id: base.id, q, r };
  if (type === 'qcm') { card.mode = 'qcm'; if (attendu) card.attendu = attendu; if (choix.length) card.choix = choix; }
  else if (type === 'trou') card.mode = 'trou';
  else if (type === 'saisie') { card.mode = 'saisie'; if (attendu) card.attendu = attendu; }
  else if (attendu) card.attendu = attendu;
  return card;
}

function typeOf(card) { return card.mode === 'qcm' ? 'qcm' : card.mode === 'trou' ? 'trou' : card.mode === 'saisie' ? 'saisie' : 'classique'; }

function renderBlockPreview(block, card) {
  const prev = block.querySelector('.ir-preview');
  const c = faceContent({ card, rev: false });
  let html = '<div class="ir-pq"></div>';
  if (card.mode === 'qcm') {
    const opts = [card.attendu || c.r.split('\n')[0], ...(card.choix || [])];
    html += '<ul class="ir-opts">' + opts.map((o, i) => '<li class="' + (i === 0 ? 'ok' : '') + '">' + escapeHtml(o) + '</li>').join('') + '</ul>';
  }
  html += '<div class="ir-pr"></div>';
  prev.innerHTML = html;
  prev.querySelector('.ir-pq').textContent = c.q;
  prev.querySelector('.ir-pr').textContent = c.r;
  prev.querySelectorAll('.ir-pq, .ir-pr').forEach((el) => { el.innerHTML = el.innerHTML.replace(/\n/g, '<br>'); });
  typeset(prev);
}

function updateBlockFields(block) {
  const type = block.querySelector('.ir-type').value;
  block.querySelector('.ir-att-box').hidden = type === 'trou';
  block.querySelector('.ir-choix-box').hidden = type !== 'qcm';
  block.querySelector('.ir-att-label').textContent = type === 'saisie' ? 'Réponse attendue' : type === 'qcm' ? 'Bonne réponse (courte)' : 'Réponse courte (associations)';
}

function renderReview() {
  const list = $('impList');
  list.innerHTML = '';
  draft.cards.forEach((entry, i) => {
    const { card } = entry;
    const li = document.createElement('li');
    li.className = 'ir' + (entry.keep ? '' : ' off');
    li.innerHTML =
      '<div class="ir-head">' +
        '<label class="check"><input type="checkbox" class="ir-keep" id="ir-keep-' + i + '"> Carte ' + (i + 1) + '</label>' +
        '<select class="ir-type" aria-label="Type de la carte ' + (i + 1) + '">' + TYPES.map((t) => '<option value="' + t + '">' + TYPE_NAMES[t] + '</option>').join('') + '</select>' +
      '</div>' +
      '<div class="ir-preview card"></div>' +
      '<details class="ir-edit"><summary>Modifier</summary>' +
        '<label>Question<textarea class="ir-q" rows="2"></textarea></label>' +
        '<label>Réponse<textarea class="ir-r" rows="2"></textarea></label>' +
        '<label class="ir-att-box"><span class="ir-att-label"></span><input class="ir-att" type="text" autocomplete="off"></label>' +
        '<label class="ir-choix-box">Mauvaises réponses, une par ligne<textarea class="ir-choix" rows="3"></textarea></label>' +
      '</details>';
    li.querySelector('.ir-keep').checked = entry.keep;
    li.querySelector('.ir-type').value = typeOf(card);
    li.querySelector('.ir-q').value = card.q;
    li.querySelector('.ir-r').value = card.r || '';
    li.querySelector('.ir-att').value = card.attendu || '';
    li.querySelector('.ir-choix').value = (card.choix || []).join('\n');
    updateBlockFields(li);
    let t;
    const onEdit = () => {
      entry.card = cardFromBlock(li, entry.card);
      saveDraftSoon();
      updateBlockFields(li);
      clearTimeout(t);
      t = setTimeout(() => renderBlockPreview(li, entry.card), 300);
    };
    li.querySelectorAll('textarea, input[type="text"]').forEach((el) => el.addEventListener('input', onEdit));
    li.querySelector('.ir-type').addEventListener('change', onEdit);
    li.querySelector('.ir-keep').addEventListener('change', (e) => {
      entry.keep = e.target.checked;
      li.classList.toggle('off', !entry.keep);
      saveDraftSoon();
      updateReviewCount();
    });
    list.appendChild(li);
    // Les formules doivent être mises en forme une fois la carte dans la page : sinon la taille
    // du texte est inconnue et les symboles sont dessinés de façon démesurée.
    renderBlockPreview(li, card);
  });
  updateReviewCount();
}

function updateReviewCount() {
  const n = draft.cards.length;
  const kept = draft.cards.filter((c) => c.keep).length;
  $('impCount2').textContent = plural(n, 'carte proposée', 'cartes proposées') + ' à partir de « ' + draft.fileName + ' » · ' + kept + (kept > 1 ? ' gardées' : ' gardée');
  $('impSave').textContent = kept ? 'Ajouter ' + plural(kept, 'carte', 'cartes') : 'Aucune carte cochée';
  $('impSave').disabled = !kept;
}

function cardIsValid(card) {
  if (!card.q) return false;
  if (card.mode === 'trou') return /\{\{.+?\}\}/.test(card.q);
  return !!(card.r || card.attendu);
}


// Fin de la relecture : les cartes générées sont effacées du serveur, le PDF aussi s'il y était gardé.
function closeDraftJob(d) {
  if (!d || !d.jobId || !canGenerate()) return;
  state.gh.rpc('close_pdf_job', { p_id: d.jobId }).catch(() => {});
  if (d.pdfPath) state.gh.deleteImportPdf(d.pdfPath);
}

async function save() {
  const kept = draft.cards.filter((c) => c.keep).map((c) => c.card);
  const bad = kept.findIndex((c) => !cardIsValid(c));
  if (bad >= 0) {
    setStatus('impSaveStatus', 'Une carte cochée est incomplète (question ou réponse vide, ou texte à trous sans {{…}}). Corrige-la ou décoche-la.', 'error');
    return;
  }
  $('impSave').disabled = true;
  setStatus('impSaveStatus', 'Enregistrement des cartes…');
  try {
    let ch;
    if ($('impDestNew').checked) {
      const nom = $('impNewName').value.trim() || draft.titre || draft.fileName.replace(/\.pdf$/i, '');
      ch = state.byId.get($('impMat').value + '-' + nom.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40));
      if (!ch) ch = await createChapterFile($('impMat').value, nom);
    } else {
      ch = state.byId.get($('impChap').value);
    }
    await updateChapterFile(ch, (list) => [...list, ...kept], 'Ajoute ' + plural(kept.length, 'carte générée', 'cartes générées') + ' depuis ' + draft.fileName);
    // Rang du paquet dans sa matière (propre au compte, enregistré avec les réglages).
    setDeckRank(ch.matiere, ch.id, Number($('impRank').value) || 0);
    const rang = S.deckRankOf(state.progress.settings, ch.matiere, ch.id);
    let stored = '';
    if (draft.pdfPath && !draft.docId && canSync()) {
      // Le cours est rangé dans le classeur, dans le même chapitre que ses cartes (case cochée à l'envoi).
      setStatus('impSaveStatus', 'Rangement du cours dans le classeur…');
      try {
        const buf = await state.gh.getImportPdf(draft.pdfPath);
        const base64 = await fileToBase64(new Blob([buf], { type: 'application/pdf' }));
        await addDocument({ base64, size: buf.byteLength, nom: draft.fileName.replace(/\.pdf$/i, ''), type: 'cours', chapId: ch.id, matiere: ch.matiere });
        stored = ' Le cours est rangé dans le classeur.';
      } catch (e) {
        stored = ' Le PDF n\'a pas pu être rangé dans le classeur (' + e.message + ').';
      }
    }
    closeDraftJob(draft);
    toast(plural(kept.length, 'carte ajoutée', 'cartes ajoutées') + ' à « ' + ch.nom + ' »' + (rang ? ', paquet classé ' + (rang === 1 ? '1er' : rang + 'e') : '') + '.' + stored);
    draft = null;
    saveDraft();
    pdfFile = null;
    resetSetup();
    showChapterCards(ch);
  } catch (e) {
    setStatus('impSaveStatus', 'Échec de l\'enregistrement : ' + e.message, 'error');
    $('impSave').disabled = false;
  }
}

function resetSetup() {
  $('impFileName').textContent = 'Aucun fichier choisi';
  $('impPick').textContent = 'Choisir un PDF';
  $('impNewName').value = '';
  $('impConsignes').value = '';
  $('impKeep').checked = false;
  $('impKeepBox').hidden = false;
  rankChoice = null;
  setStatus('impStatus', '');
  setStatus('impSaveStatus', '');
}

function discard() {
  closeDraftJob(draft);
  draft = null;
  saveDraft();
  $('impDiscardConfirm').hidden = true;
  setStatus('impSaveStatus', '');
  showStep('setup');
  updateGenerate();
  refreshQuota();
}

export function bindImport() {
  if ($('importBtn')) $('importBtn').addEventListener('click', openImport);
  $('impBack').addEventListener('click', () => route()); // la génération continue sur le serveur
  $('impFile').addEventListener('change', (e) => pickPdf(e.target));
  $('impMat').addEventListener('change', fillChapters);
  $('impDestNew').addEventListener('change', updateDest);
  $('impDestOld').addEventListener('change', updateDest);
  [...TYPES.map((t) => 'impT-' + t), ...FOCUS.map((f) => 'impF-' + f)].forEach((id) => $(id).addEventListener('change', updateGenerate));
  $('impGo').addEventListener('click', generate);
  $('impCancel').addEventListener('click', cancelJob);
  $('impAll').addEventListener('click', () => { draft.cards.forEach((c) => { c.keep = true; }); saveDraft(); renderReview(); });
  $('impNone').addEventListener('click', () => { draft.cards.forEach((c) => { c.keep = false; }); saveDraft(); renderReview(); });
  $('impChap').addEventListener('change', fillRank);
  // Un autre paquet choisi : le rang proposé redevient le sien.
  ['impMat', 'impChap', 'impDestNew', 'impDestOld'].forEach((id) => $(id).addEventListener('change', () => { rankChoice = null; fillRank(); }));
  $('impRank').addEventListener('change', () => { rankChoice = Number($('impRank').value) || 0; rememberDest(); });
  ['impMat', 'impChap', 'impDestNew', 'impDestOld'].forEach((id) => $(id).addEventListener('change', rememberDest));
  $('impNewName').addEventListener('input', rememberDest);
  $('impResume').addEventListener('click', openImport);
  // Au retour sur l'appli (téléphone), la connexion en direct a pu être coupée : on relit le statut.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && job) refreshJob(); });
  $('impSave').addEventListener('click', save);
  $('impDiscard').addEventListener('click', () => { $('impDiscardConfirm').hidden = false; });
  $('impDiscardYes').addEventListener('click', discard);
  $('impDiscardNo').addEventListener('click', () => { $('impDiscardConfirm').hidden = true; });
}
