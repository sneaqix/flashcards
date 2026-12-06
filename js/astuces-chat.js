// Onglet Astuces : assistant conversationnel (une conversation par compte).
// L'élève explique une erreur ou une méthode, joint des photos ou des PDF ; le serveur (server/assistant-worker.py)
// répond avec un texte et des brouillons (nouvelle astuce, modification, nouveau paquet). L'assistant ne crée rien :
// c'est ici, quand l'élève valide un brouillon, que l'astuce est enregistrée (fonctions de js/astuces-data.js, RLS).
// Table astuce_chat_messages et fonctions asc_* : tools/supabase-astuces-chat.sql.
import { $, state, escapeHtml, textHtml, typeset, toast, setStatus, plural, showView, route, renderFace } from './ui.js?v=20261206010016';
import {
  ast, loadAstuces, paquetLabel, createPaquet, saveAstuce, typeInfo,
} from './astuces-data.js?v=20261206010016';
import { attachSymbar } from './symbar.js?v=20261206010016';
import { compressPhoto } from './astuces-photo.js?v=20261206010016';
import { openAstuce } from './astuces.js?v=20261206010016';

const BUCKET = 'astuces-chat';
const MAX_TEXT = 4000;
const MAX_FILES = 4;
const MAX_PDF = 20 * 1024 * 1024;
const STUCK_MS = 10 * 60000;   // message pas encore pris par le serveur : proposer de l'annuler

const chat = {
  loaded: false,
  msgs: [],          // messages du plus ancien au plus récent
  att: [],           // pièces jointes prêtes à envoyer : { kind: 'image' | 'pdf', blob, nom, url? }
  sending: false,
  busy: new Set(),   // brouillons en cours d'enregistrement (« message:brouillon »)
  stopWatch: null,
  stickBottom: true,
};
const files = new Map(); // chemin -> URL blob: des pièces jointes déjà lues

const pendingMsg = () => chat.msgs.find((m) => m.role === 'user' && (m.statut === 'en_attente' || m.statut === 'en_cours'));
const visible = () => !$('view-ascchat').hidden;

// =====================================================================
// Ouverture, chargement, suivi en direct
// =====================================================================
export async function openChat() {
  if (!state.astucesOn) return;
  showView('ascchat');
  layout();
  if (!chat.loaded) $('ascList').innerHTML = '<p class="sub asc-loading">Chargement de la conversation…</p>';
  try {
    await loadAstuces();
    await loadMessages();
  } catch (e) {
    $('ascList').innerHTML = '<p class="status error">Conversation illisible : ' + escapeHtml(e.message) + '</p>';
    return;
  }
  chat.stickBottom = true;
  render();
  watch();
}

// Ouverture depuis la notification « L'assistant a répondu » (./#assistant).
export function openChatFromLink() {
  history.replaceState(null, '', '#astuces');
  if (!state.astucesOn) { route(); return; }
  route();
  openChat();
}

async function loadMessages() {
  const rows = await state.gh.rest('GET', 'astuce_chat_messages?select=*&order=created_at.asc&limit=500');
  chat.msgs = rows || [];
  chat.loaded = true;
}

let reloadTimer = null;
function onRemoteChange() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(async () => {
    const before = new Set(chat.msgs.map((m) => m.id));
    try { await loadMessages(); } catch (e) { return; }
    const fresh = chat.msgs.filter((m) => m.role === 'assistant' && !before.has(m.id));
    if (fresh.length && !visible() && document.visibilityState === 'visible') toast('L\'assistant a répondu : ouvre Astuces › Assistant.');
    markRead();
    if (visible()) render();
    if (!pendingMsg() && !visible()) unwatch();
  }, 300);
}
// Suivi des messages du compte (Realtime, règles RLS appliquées) : tant que le chat est ouvert ou qu'un message attend.
function watch() {
  if (chat.stopWatch) return;
  chat.stopWatch = state.gh.watchRows('astuce_chat_messages', '*', 'user_id=eq.' + state.gh.userId, onRemoteChange);
}
function unwatch() {
  if (chat.stopWatch) { chat.stopWatch(); chat.stopWatch = null; }
}

// Réponses vues dans l'appli (au premier plan) : le serveur n'envoie pas de notification.
function markRead() {
  if (document.visibilityState !== 'visible') return;
  chat.msgs.filter((m) => m.role === 'assistant' && !m.lu_at).forEach((m) => {
    m.lu_at = new Date().toISOString();
    state.gh.rpc('asc_marquer_lu', { p_id: m.id }).catch(() => {});
  });
}

// =====================================================================
// Affichage
// =====================================================================
function fieldLabel(name) {
  return { declencheur: 'Si je vois…', reflexe: 'Je pense à…', exemple: 'Exemple ou piège', type_erreur: 'Type d\'erreur', paquet: 'Paquet' }[name] || name;
}
function typeText(code) {
  const t = typeInfo(code);
  return t ? t.sigle + ' · ' + t.nom : 'Aucun';
}
// Paquet d'un brouillon : existant, à créer (brouillon « paquet » du même message) ou aucun.
function paquetText(m, v) {
  if (!v) return 'Sans paquet';
  if (v.id) { const p = ast.paquets.find((x) => x.id === v.id); return p ? paquetLabel(p) : 'Paquet supprimé (sans paquet)'; }
  const d = (m.brouillons || []).find((b) => b.type === 'paquet' && b.ref === v.ref);
  if (!d) return 'Sans paquet';
  if (d.etat === 'valide' && d.resultat) { const p = ast.paquets.find((x) => x.id === d.resultat); if (p) return paquetLabel(p); }
  return 'Nouveau paquet : ' + d.matiere + ' › ' + d.nom;
}
const short = (s, n = 140) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function pjHtml(m) {
  const list = m.pieces_jointes || [];
  if (!list.length) return '';
  return '<div class="asc-pjs">' + list.map((pj) => pj.type === 'image'
    ? '<button type="button" class="asc-pj asc-pj-img" data-act="pj" data-path="' + escapeHtml(pj.chemin) + '" aria-label="Ouvrir la photo ' + escapeHtml(pj.nom) + '"><img alt="" data-thumb="' + escapeHtml(pj.chemin) + '"></button>'
    : '<button type="button" class="asc-pj" data-act="pj" data-path="' + escapeHtml(pj.chemin) + '">📄 ' + escapeHtml(pj.nom) + '</button>').join('') + '</div>';
}

function actionsHtml(m, b) {
  const k = ' data-msg="' + escapeHtml(m.id) + '" data-b="' + escapeHtml(b.id) + '"';
  const busy = chat.busy.has(m.id + ':' + b.id) ? ' disabled' : '';
  if (b.etat === 'valide') {
    return '<div class="asc-dact"><span class="asc-state ok">✓ ' + (b.type === 'paquet' ? 'Paquet créé' : b.type === 'modification' ? 'Modification enregistrée' : 'Astuce ajoutée') + '</span>' +
      (b.type !== 'paquet' && b.resultat ? '<button type="button" class="ghost small" data-act="open" data-id="' + escapeHtml(b.resultat) + '">Voir</button>' : '') + '</div>';
  }
  if (b.etat === 'ignore') {
    return '<div class="asc-dact"><span class="asc-state">Ignoré</span><button type="button" class="ghost small" data-act="restore"' + k + busy + '>Annuler</button></div>';
  }
  const blocked = b.type === 'modification' && !ast.items.some((a) => a.id === b.astuce_id);
  return '<div class="asc-dact">' +
    '<button type="button" class="primary small" data-act="valider"' + k + busy + (blocked ? ' disabled' : '') + '>Valider</button>' +
    (b.type !== 'paquet' ? '<button type="button" class="ghost small" data-act="modifier"' + k + busy + (blocked ? ' disabled' : '') + '>Modifier</button>' : '') +
    '<button type="button" class="ghost small" data-act="ignorer"' + k + busy + '>Ignorer</button></div>';
}

function draftHtml(m, b) {
  let head = '', body = '';
  if (b.type === 'paquet') {
    head = 'Nouveau paquet';
    body = '<p class="asc-dline"><b>' + escapeHtml(b.matiere) + '</b> › ' + escapeHtml(b.nom) + '</p>';
  } else if (b.type === 'astuce') {
    const t = typeInfo(b.type_erreur);
    head = 'Nouvelle astuce · ' + escapeHtml(paquetText(m, b.paquet)) + (t ? ' · ' + escapeHtml(t.sigle) : '');
    body = '<p class="tag">Si je vois…</p><div class="asc-tex">' + textHtml(b.declencheur) + '</div>' +
      '<p class="tag">Je pense à…</p><div class="asc-tex">' + textHtml(b.reflexe) + '</div>' +
      (b.exemple ? '<p class="tag">Exemple ou piège</p><div class="asc-tex">' + textHtml(b.exemple) + '</div>' : '');
    const sim = b.ressemble_a && ast.items.find((a) => a.id === b.ressemble_a);
    if (sim) {
      body += '<p class="asc-warn">⚠ Ressemble à : <button type="button" class="linklike" data-act="open" data-id="' + escapeHtml(sim.id) + '">' +
        textHtml(short(sim.declencheur)) + '</button></p>';
    }
  } else if (b.type === 'modification') {
    const a = ast.items.find((x) => x.id === b.astuce_id);
    head = 'Modification d\'une astuce';
    if (!a) {
      body = '<p class="asc-warn">Cette astuce a été supprimée depuis : modification impossible.</p>';
    } else {
      body = '<div class="asc-tex asc-target">' + textHtml(short(a.declencheur, 200)) + '</div>';
      // Champs proposés identiques à l'astuce actuelle : rien à montrer.
      const same = (name, v) => (name === 'paquet' ? (v && v.id ? v.id : v ? 'ref' : null) === (a.paquet_id || null)
        : String(v || '').trim() === String(a[name] || '').trim());
      const changed = Object.entries(b.champs || {}).filter(([name, v]) => !same(name, v));
      if (!changed.length) body += '<p class="sub">Aucun changement par rapport à l\'astuce actuelle.</p>';
      changed.forEach(([name, v]) => {
        let before, after;
        if (name === 'type_erreur') { before = escapeHtml(typeText(a.type_erreur)); after = escapeHtml(typeText(v)); }
        else if (name === 'paquet') {
          before = escapeHtml(paquetLabel(ast.paquets.find((p) => p.id === a.paquet_id)));
          after = escapeHtml(paquetText(m, v));
        } else { before = a[name] ? textHtml(a[name]) : '<i>vide</i>'; after = v ? textHtml(v) : '<i>vide</i>'; }
        body += '<div class="asc-diff"><p class="tag">' + escapeHtml(fieldLabel(name)) + '</p>' +
          '<div class="asc-before"><span class="asc-dl">Avant</span><div class="asc-tex">' + before + '</div></div>' +
          '<div class="asc-after"><span class="asc-dl">Après</span><div class="asc-tex">' + after + '</div></div></div>';
      });
      if (b.raison) body += '<p class="sub asc-reason">' + textHtml(b.raison) + '</p>';
    }
  }
  return '<article class="asc-draft is-' + escapeHtml(b.etat || 'en_attente') + '"><p class="asc-dhead">' + head + '</p>' + body + actionsHtml(m, b) + '</article>';
}

function messageHtml(m) {
  if (m.role === 'user') {
    let html = '<div class="asc-msg asc-user"><div class="asc-bubble">' + (m.contenu ? '<div class="asc-tex">' + textHtml(m.contenu) + '</div>' : '') + pjHtml(m) + '</div></div>';
    if (m.statut === 'en_attente' || m.statut === 'en_cours') {
      const stuck = m.statut === 'en_attente' && Date.now() - Date.parse(m.created_at) > STUCK_MS;
      html += '<div class="asc-msg asc-bot"><div class="asc-bubble asc-wait" role="status">' +
        (stuck ? 'Le serveur ne répond pas pour l\'instant. <button type="button" class="ghost small" data-act="cancel" data-id="' + escapeHtml(m.id) + '">Annuler le message</button>'
          : '<span class="spinner" aria-hidden="true"></span> L\'assistant réfléchit…') + '</div></div>';
    } else if (m.statut === 'erreur') {
      html += '<div class="asc-msg asc-bot"><div class="asc-bubble asc-err" role="alert"><p>' + escapeHtml(m.erreur || 'Erreur.') + '</p>' +
        '<button type="button" class="ghost small" data-act="retry" data-id="' + escapeHtml(m.id) + '">Réessayer</button></div></div>';
    }
    return html;
  }
  const drafts = m.brouillons || [];
  const pending = drafts.filter((b) => b.etat === 'en_attente' && !(b.type === 'modification' && !ast.items.some((a) => a.id === b.astuce_id)));
  return '<div class="asc-msg asc-bot"><div class="asc-bubble"><div class="asc-tex">' + textHtml(m.contenu) + '</div></div>' +
    (drafts.length ? '<div class="asc-drafts">' + drafts.map((b) => draftHtml(m, b)).join('') +
      (pending.length > 1 ? '<button type="button" class="ghost small asc-all" data-act="all" data-msg="' + escapeHtml(m.id) + '">Tout valider (' + pending.length + ')</button>' : '') + '</div>' : '') +
    '</div>';
}

function render() {
  const list = $('ascList');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  list.innerHTML = chat.msgs.length ? chat.msgs.map(messageHtml).join('')
    : '<div class="asc-msg asc-bot"><div class="asc-bubble asc-intro"><p>Explique-moi une erreur que tu as faite, une méthode ou un piège : je te propose des astuces à valider.</p>' +
      '<p class="sub">Par exemple : « En DS j\'ai oublié de vérifier que la série était à termes positifs avant d\'utiliser l\'équivalent. » Tu peux joindre une photo de ta copie ou un PDF. Je peux aussi améliorer une astuce existante.</p></div></div>';
  typeset(list);
  loadThumbs(list);
  if (chat.stickBottom || atBottom) list.scrollTop = list.scrollHeight;
  chat.stickBottom = false;
  markRead();
  paintComposer();
}

// Miniatures des photos jointes (bucket privé : lues avec le jeton du compte).
async function fileUrl(path) {
  if (files.has(path)) return files.get(path);
  const url = URL.createObjectURL(await state.gh.getObject(BUCKET, path));
  files.set(path, url);
  return url;
}
function loadThumbs(root) {
  root.querySelectorAll('img[data-thumb]').forEach((img) => {
    fileUrl(img.dataset.thumb).then((u) => { img.src = u; }).catch(() => { img.alt = 'Photo illisible'; });
  });
}

// =====================================================================
// Brouillons : valider, modifier, ignorer
// =====================================================================
const findMsg = (id) => chat.msgs.find((m) => m.id === id);
const findDraft = (m, id) => (m.brouillons || []).find((b) => b.id === id);

async function setEtat(m, b, etat, resultat = null) {
  await state.gh.rpc('asc_brouillon', { p_message: m.id, p_brouillon: b.id, p_etat: etat, p_resultat: resultat });
  b.etat = etat;
  if (resultat) b.resultat = resultat; else if (etat !== 'valide') delete b.resultat;
}

// Paquet d'un brouillon « paquet » : créé s'il ne l'est pas encore (ou repris s'il existe déjà sous ce nom).
async function ensurePaquet(m, d) {
  if (d.etat === 'valide' && d.resultat && ast.paquets.some((p) => p.id === d.resultat)) return d.resultat;
  let id;
  try {
    id = (await createPaquet(d.matiere, d.nom)).id;
  } catch (e) {
    const same = ast.paquets.find((p) => p.matiere.toLowerCase() === d.matiere.trim().toLowerCase() && p.nom.toLowerCase() === d.nom.trim().toLowerCase());
    if (!same) throw e;
    id = same.id;
  }
  await setEtat(m, d, 'valide', id);
  return id;
}
async function resolvePaquet(m, v) {
  if (!v) return null;
  if (v.id) return ast.paquets.some((p) => p.id === v.id) ? v.id : null;
  const d = (m.brouillons || []).find((b) => b.type === 'paquet' && b.ref === v.ref);
  return d ? ensurePaquet(m, d) : null;
}

async function applyDraft(m, b) {
  if (b.type === 'paquet') { await ensurePaquet(m, b); return; }
  if (b.type === 'astuce') {
    const row = await saveAstuce(null, {
      declencheur: b.declencheur, reflexe: b.reflexe, exemple: b.exemple || '',
      paquet_id: await resolvePaquet(m, b.paquet), type_erreur: b.type_erreur || '',
    });
    await setEtat(m, b, 'valide', row.id);
    return;
  }
  // Modification : seuls les champs proposés changent, le reste de l'astuce est gardé tel quel.
  const a = ast.items.find((x) => x.id === b.astuce_id);
  if (!a) throw new Error('Cette astuce a été supprimée depuis.');
  const c = b.champs || {};
  const row = await saveAstuce(a.id, {
    declencheur: 'declencheur' in c ? c.declencheur : a.declencheur,
    reflexe: 'reflexe' in c ? c.reflexe : a.reflexe,
    exemple: 'exemple' in c ? (c.exemple || '') : (a.exemple || ''),
    paquet_id: 'paquet' in c ? await resolvePaquet(m, c.paquet) : a.paquet_id,
    type_erreur: 'type_erreur' in c ? (c.type_erreur || '') : (a.type_erreur || ''),
  });
  await setEtat(m, b, 'valide', row.id);
}

async function withDraft(m, b, fn) {
  const key = m.id + ':' + b.id;
  if (chat.busy.has(key)) return;
  chat.busy.add(key);
  render();
  try {
    await fn();
  } catch (e) {
    toast('Brouillon non enregistré : ' + e.message);
  } finally {
    chat.busy.delete(key);
    if (visible()) render();
  }
}

async function validateAll(m) {
  // Paquets d'abord, puis nouvelles astuces, puis modifications.
  const order = { paquet: 0, astuce: 1, modification: 2 };
  const list = (m.brouillons || []).filter((b) => b.etat === 'en_attente').sort((x, y) => order[x.type] - order[y.type]);
  let n = 0;
  for (const b of list) {
    if (b.etat !== 'en_attente') continue; // paquet déjà créé par une astuce précédente
    if (b.type === 'modification' && !ast.items.some((a) => a.id === b.astuce_id)) continue;
    try {
      chat.busy.add(m.id + ':' + b.id);
      render();
      await applyDraft(m, b);
      n++;
    } catch (e) {
      toast('Arrêt : ' + e.message);
      break;
    } finally {
      chat.busy.delete(m.id + ':' + b.id);
    }
  }
  if (n) toast(plural(n, 'brouillon enregistré', 'brouillons enregistrés') + '.');
  render();
}

// « Modifier » : formulaire complet prérempli ; le brouillon passe à « validé » une fois l'astuce enregistrée.
async function editDraft(m, b) {
  const back = () => openChat();
  const onSaved = (row) => setEtat(m, b, 'valide', row.id);
  if (b.type === 'astuce') {
    let paquet_id = null;
    try { paquet_id = await resolvePaquet(m, b.paquet); } catch (e) { toast('Paquet non créé : ' + e.message); }
    openAstuce(null, { declencheur: b.declencheur, reflexe: b.reflexe, exemple: b.exemple || '', paquet_id, type_erreur: b.type_erreur || '', focus: 'asfTrig', onSaved, back });
    return;
  }
  const a = ast.items.find((x) => x.id === b.astuce_id);
  if (!a) { toast('Cette astuce a été supprimée depuis.'); return; }
  const c = b.champs || {};
  const preset = { onSaved, back };
  ['declencheur', 'reflexe', 'exemple', 'type_erreur'].forEach((k) => { if (k in c) preset[k] = c[k] || ''; });
  if ('paquet' in c) {
    try { preset.paquet_id = await resolvePaquet(m, c.paquet); } catch (e) { toast('Paquet non créé : ' + e.message); }
  }
  openAstuce(a.id, preset);
}

// =====================================================================
// Saisie et envoi
// =====================================================================
function paintComposer() {
  const pending = !!pendingMsg();
  const blocked = pending || chat.sending;
  $('ascSend').disabled = blocked || (!$('ascInput').value.trim() && !chat.att.length);
  $('ascPhoto').disabled = $('ascPdf').disabled = blocked || chat.att.length >= MAX_FILES;
  $('ascComposer').classList.toggle('blocked', blocked);
  if (pending && !chat.sending) setStatus('ascStatus', 'Attends la réponse de l\'assistant avant d\'envoyer un autre message.');
  else if (!chat.sending && $('ascStatus').classList.contains('wait')) setStatus('ascStatus', '');
  if (pending) $('ascStatus').classList.add('wait');
  const box = $('ascAtt');
  box.hidden = !chat.att.length;
  box.innerHTML = chat.att.map((p, i) => '<span class="asc-chip">' + (p.kind === 'pdf' ? '📄 ' : '📷 ') + escapeHtml(short(p.nom, 28)) +
    ' <small>' + Math.max(1, Math.round(p.blob.size / 1024)) + ' Ko</small>' +
    '<button type="button" data-rm="' + i + '" aria-label="Retirer ' + escapeHtml(p.nom) + '">×</button></span>').join('');
  layout();
}

let previewTimer;
function updatePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    const text = $('ascInput').value.trim();
    const box = $('ascInputPrev');
    box.hidden = !text;
    if (text) renderFace(box, text); else box.innerHTML = '';
    layout();
  }, 250);
  paintComposer();
}

async function addFile(input, kind) {
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  if (chat.att.length >= MAX_FILES) { setStatus('ascStatus', 'Pièces jointes : 4 au maximum par message.', 'error'); return; }
  try {
    if (kind === 'pdf') {
      if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') throw new Error('Choisis un fichier PDF.');
      if (file.size > MAX_PDF) throw new Error('Ce PDF dépasse 20 Mo : découpe-le en plusieurs parties.');
      chat.att.push({ kind, blob: new Blob([file], { type: 'application/pdf' }), nom: file.name || 'document.pdf' });
    } else {
      setStatus('ascStatus', 'Compression de la photo…');
      chat.att.push({ kind, blob: await compressPhoto(file), nom: (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg' });
      setStatus('ascStatus', '');
    }
  } catch (e) {
    setStatus('ascStatus', e.message, 'error');
  }
  paintComposer();
}

async function send() {
  const text = $('ascInput').value.trim();
  if (chat.sending || pendingMsg() || (!text && !chat.att.length)) return;
  if (text.length > MAX_TEXT) { setStatus('ascStatus', 'Message trop long : 4 000 caractères au maximum.', 'error'); return; }
  chat.sending = true;
  paintComposer();
  setStatus('ascStatus', chat.att.length ? 'Envoi des pièces jointes…' : 'Envoi…');
  const uploaded = [];
  try {
    for (const p of chat.att) {
      const path = state.gh.userId + '/' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + (p.kind === 'pdf' ? '.pdf' : '.jpg');
      await state.gh.putObject(BUCKET, path, p.blob);
      uploaded.push({ chemin: path, nom: p.nom });
      if (p.kind === 'image') files.set(path, URL.createObjectURL(p.blob));
    }
    await state.gh.rpc('asc_envoyer', { p_contenu: text, p_pieces: uploaded });
    $('ascInput').value = '';
    chat.att = [];
    $('ascInputPrev').hidden = true;
    $('ascInputPrev').innerHTML = '';
    setStatus('ascStatus', '');
    await loadMessages();
    chat.stickBottom = true;
    watch();
  } catch (e) {
    uploaded.forEach((u) => state.gh.deleteObject(BUCKET, u.chemin).catch(() => {}));
    const msg = /limite atteinte|déjà en cours|trop long|trop volumineuse|non activé/.test(e.message) ? e.message : 'Message non envoyé : ' + e.message;
    setStatus('ascStatus', msg.charAt(0).toUpperCase() + msg.slice(1), 'error');
  } finally {
    chat.sending = false;
    render();
  }
}

async function resetChat() {
  if (!confirm('Commencer une nouvelle conversation ? Tous les messages et leurs pièces jointes seront supprimés. Les astuces déjà validées restent.')) return;
  try {
    const paths = await state.gh.rpc('asc_reinitialiser') || [];
    paths.forEach((p) => state.gh.deleteObject(BUCKET, p).catch(() => {})); // fichiers restants : nettoyés par le serveur
    files.forEach((u) => URL.revokeObjectURL(u));
    files.clear();
    chat.msgs = [];
    toast('Nouvelle conversation.');
    render();
  } catch (e) {
    toast('Conversation non supprimée : ' + e.message);
  }
}

// =====================================================================
// Mise en page : la conversation remplit l'écran, la saisie reste en bas, au-dessus du clavier du téléphone
// =====================================================================
const phone = matchMedia('(max-width: 899px)');
function layout() {
  const view = $('view-ascchat');
  if (view.hidden) return;
  const vv = window.visualViewport;
  const vh = vv ? vv.height : window.innerHeight;   // hauteur visible (au-dessus du clavier)
  const offTop = vv ? vv.offsetTop : 0;             // décalage de la zone visible quand Safari fait glisser la page
  if (phone.matches) {
    // Téléphone : la vue est fixée sur la zone visible (css/app.css), indépendamment du défilement de la page.
    // Sans clavier : sous l'en-tête et au-dessus de la barre d'onglets ; pendant la frappe : tout l'écran visible.
    const typing = document.body.classList.contains('asc-typing');
    const header = document.querySelector('header.top');
    const head = typing || !header ? 0 : header.offsetTop + header.offsetHeight + 6;
    const tabs = typing ? 0 : (document.querySelector('.tabs') || {}).offsetHeight || 0;
    view.style.setProperty('--asc-top', Math.round(offTop + head) + 'px');
    view.style.setProperty('--asc-h', Math.max(200, Math.round(vh - head - tabs)) + 'px');
    return;
  }
  const top = view.getBoundingClientRect().top;
  view.style.setProperty('--asc-h', Math.max(260, Math.round(offTop + vh - top - 18)) + 'px');
}
let blurTimer;
function setTyping(on) {
  clearTimeout(blurTimer);
  if (on) { document.body.classList.add('asc-typing'); layout(); return; }
  // Petit délai : un appui sur « Envoyer » ne doit pas être perdu pendant que la barre du bas réapparaît.
  blurTimer = setTimeout(() => { document.body.classList.remove('asc-typing'); layout(); }, 200);
}

// =====================================================================
export function bindAstucesChat() {
  attachSymbar($('ascSymbar'), [$('ascInput')]);
  $('ascInput').addEventListener('input', updatePreview);
  $('ascInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); send(); }
  });
  $('ascInput').addEventListener('focus', () => { if (phone.matches) setTyping(true); });
  $('ascInput').addEventListener('blur', () => setTyping(false));
  $('ascSend').addEventListener('click', send);
  $('ascPhoto').addEventListener('change', () => addFile($('ascPhoto'), 'image'));
  $('ascPdf').addEventListener('change', () => addFile($('ascPdf'), 'pdf'));
  $('ascAtt').addEventListener('click', (e) => {
    const b = e.target.closest('[data-rm]');
    if (b) { chat.att.splice(Number(b.dataset.rm), 1); paintComposer(); }
  });
  $('ascBack').addEventListener('click', () => { if (!pendingMsg()) unwatch(); route(); });
  $('ascReset').addEventListener('click', resetChat);
  $('ascList').addEventListener('click', async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    const act = el.dataset.act;
    if (act === 'open') { openAstuce(el.dataset.id, { back: () => openChat() }); return; }
    if (act === 'pj') {
      const w = window.open('', '_blank'); // ouvert tout de suite (sinon bloqué après l'attente)
      try { const u = await fileUrl(el.dataset.path); if (w) w.location = u; else location.href = u; } catch (err) { if (w) w.close(); toast('Pièce jointe illisible : ' + err.message); }
      return;
    }
    if (act === 'retry' || act === 'cancel') {
      try {
        await state.gh.rpc(act === 'retry' ? 'asc_reessayer' : 'asc_annuler', { p_id: el.dataset.id });
        await loadMessages();
        watch();
        render();
      } catch (err) { toast(err.message); }
      return;
    }
    const m = findMsg(el.dataset.msg);
    if (!m) return;
    if (act === 'all') { validateAll(m); return; }
    const b = findDraft(m, el.dataset.b);
    if (!b) return;
    if (act === 'valider') withDraft(m, b, () => applyDraft(m, b));
    else if (act === 'ignorer') withDraft(m, b, () => setEtat(m, b, 'ignore'));
    else if (act === 'restore') withDraft(m, b, () => setEtat(m, b, 'en_attente'));
    else if (act === 'modifier') editDraft(m, b);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', layout);
    window.visualViewport.addEventListener('scroll', layout);
  }
  window.addEventListener('resize', layout);
  // Retour dans l'appli pendant qu'un message attend : on relit (un message Realtime a pu se perdre).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !chat.loaded) return;
    if (pendingMsg() || visible()) onRemoteChange();
  });
}
