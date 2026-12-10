// Onglet Astuces : sessions de révision. Recto : déclencheur ; verso : réflexe et exemple.
//  - 'srs' (révision espacée) : Raté, Hésité, Instantané = notes FSRS 1, 2, 3 de js/scheduler.js ; une astuce encore
//    en apprentissage revient dans la session quand son heure arrive.
//  - 'test' (test complet) et 'epreuve' (Avant l'épreuve) : Faux, Hésitant, Su ; seule une ligne d'historique est
//    écrite, la planification ne change pas. Bilan à la fin, avec « Refaire les rouges et oranges ».
import { $, renderFace, toast, setStatus, plural, showView, route, escapeHtml, textHtml, typeset } from './ui.js?v=20261210235449';
import {
  ast, paquetOf, paquetLabel, typeInfo, dueTime, gradePreviews, recordGrade, logResult, setFavori, LEARN_AHEAD,
} from './astuces-data.js?v=20261210235449';
import { photoUrl } from './astuces-photo.js?v=20261210235449';

const LABELS = {
  srs: ['🔴 Raté', '🟠 Hésité', '🟢 Instantané'],
  test: ['🔴 Faux', '🟠 Hésitant', '🟢 Su'],
};
const labelsOf = (mode) => (mode === 'srs' ? LABELS.srs : LABELS.test);

let rs = null; // session : { mode, label, queue: [id], done, results: Map id -> note, cur, shown, shownAt, busy }

const byId = (id) => ast.items.find((a) => a.id === id);

export function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

// Révision espacée des astuces dues (bouton « Réviser » de l'onglet).
export function startAstucesReview(items, label) {
  startAstucesSession(shuffle(items.slice()), { mode: 'srs', label });
}

// items : astuces dans l'ordre de passage ; mode : 'srs' | 'test' | 'epreuve'.
export function startAstucesSession(items, { mode = 'srs', label = 'Astuces' } = {}) {
  if (!items.length) { toast(mode === 'srs' ? 'Aucune astuce à revoir pour l\'instant.' : 'Aucune astuce dans cette sélection.'); return; }
  rs = { mode, label, queue: items.map((a) => a.id), done: 0, results: new Map(), cur: null, shown: false, shownAt: 0, busy: false };
  $('asrLabel').textContent = label;
  labelsOf(mode).forEach((txt, i) => { $('asrGrade').querySelectorAll('.as-gl')[i].textContent = txt; });
  $('asrGrade').classList.toggle('as-grade-test', mode !== 'srs');
  $('asrKeys').textContent = 'Espace : voir, puis ' + (mode === 'srs' ? 'Instantané' : 'Su') + ' · 1 à 3 : noter · F : favori · Échap : quitter';
  $('asrMain').hidden = false;
  $('asrDone').hidden = true;
  showView('asrevue');
  next();
}

// Prochaine astuce. Révision espacée : la première déjà due, sinon celle en apprentissage qui revient le plus tôt
// (au plus 20 minutes d'avance). Test et épreuve : simplement la suivante. null quand il n'y a plus rien.
function pick() {
  rs.queue = rs.queue.filter((id) => { const a = byId(id); return a && !a.a_completer; });
  if (rs.mode !== 'srs') return rs.queue.length ? byId(rs.queue.shift()) : null;
  const now = Date.now();
  let soonest = null;
  for (const id of rs.queue) {
    const a = byId(id);
    const t = dueTime(a);
    if (t <= now) { soonest = a; break; }
    if (t <= now + LEARN_AHEAD && (!soonest || t < dueTime(soonest))) soonest = a;
  }
  if (soonest) rs.queue.splice(rs.queue.indexOf(soonest.id), 1);
  return soonest;
}

function paintStar(a) {
  const b = $('asrFav');
  b.textContent = a.favori ? '★' : '☆';
  b.classList.toggle('on', !!a.favori);
  b.setAttribute('aria-pressed', String(!!a.favori));
  b.setAttribute('aria-label', a.favori ? 'Retirer des favoris' : 'Ajouter aux favoris');
}

function next() {
  const a = pick();
  if (!a) { finish(); return; }
  rs.cur = a.id;
  rs.shown = false;
  const t = typeInfo(a.type_erreur);
  $('asrTag').textContent = paquetLabel(paquetOf(a)) + (t ? ' · ' + t.sigle + ' (' + t.nom + ')' : '');
  paintStar(a);
  renderFace($('asrTrig'), a.declencheur);
  $('asrBack').hidden = true;
  $('asrShow').hidden = false;
  $('asrGrade').hidden = true;
  setStatus('asrStatus', '');
  const left = rs.queue.length + 1;
  $('asrCounter').textContent = plural(left, 'restante', 'restantes');
  $('asrProgress').style.width = Math.round(rs.done / (rs.done + left) * 100) + '%';
  rs.shownAt = Date.now();
}

function show() {
  if (!rs || rs.shown) return;
  const a = byId(rs.cur);
  if (!a) { next(); return; }
  rs.shown = true;
  renderFace($('asrRefl'), a.reflexe);
  const ex = (a.exemple || '').trim();
  $('asrExBox').hidden = !ex;
  if (ex) renderFace($('asrEx'), ex);
  showPhoto(a);
  const delays = rs.mode === 'srs' ? gradePreviews(a) : ['', '', ''];
  $('asrGrade').querySelectorAll('.g').forEach((b, i) => { b.querySelector('small').textContent = delays[i]; });
  $('asrBack').hidden = false;
  $('asrShow').hidden = true;
  $('asrGrade').hidden = false;
}

// Photo au verso (sous l'exemple) ; un clic l'ouvre en grand dans un nouvel onglet.
function showPhoto(a) {
  const box = $('asrPhotoBox'), link = $('asrPhotoLink'), img = $('asrPhoto');
  box.hidden = true;
  img.removeAttribute('src');
  link.removeAttribute('href');
  if (!a.photo) return;
  const id = a.id;
  photoUrl(a.photo)
    .then((url) => {
      if (!rs || rs.cur !== id || !rs.shown) return;
      img.src = url;
      link.href = url;
      box.hidden = false;
    })
    .catch((e) => { if (rs && rs.cur === id) setStatus('asrStatus', 'Photo illisible : ' + e.message, 'error'); });
}

async function grade(g) {
  if (!rs || !rs.shown || rs.busy) return;
  const a = byId(rs.cur);
  if (!a) { next(); return; }
  rs.busy = true;
  const buttons = $('asrGrade').querySelectorAll('button');
  buttons.forEach((b) => { b.disabled = true; });
  setStatus('asrStatus', 'Enregistrement…');
  try {
    const ms = Date.now() - rs.shownAt;
    if (rs.mode === 'srs') {
      const { row, logged } = await recordGrade(a, g, ms);
      if (!logged) toast('Note enregistrée, mais pas dans l\'historique.');
      if (row.srs && row.srs.state !== 'review') rs.queue.push(row.id); // revient plus tard dans la session
    } else {
      await logResult(a, rs.mode, g, ms);
      rs.results.set(a.id, g);
    }
    rs.done++;
    next();
  } catch (e) {
    // Rien n'a changé : l'astuce reste affichée et on peut réessayer.
    setStatus('asrStatus', 'Note non enregistrée : ' + e.message + ' Réessaie.', 'error');
  } finally {
    if (rs) rs.busy = false;
    buttons.forEach((b) => { b.disabled = false; });
  }
}

async function toggleFavori() {
  const a = rs && byId(rs.cur);
  if (!a) return;
  const on = !a.favori;
  a.favori = on; // affiché tout de suite, rétabli en cas d'échec
  paintStar(a);
  try {
    paintStar(await setFavori(a, on));
  } catch (e) {
    a.favori = !on;
    paintStar(a);
    toast('Favori non enregistré : ' + e.message);
  }
}

// ---------- Fin de session ----------
function finish() {
  rs.cur = null;
  rs.shown = false;
  $('asrCounter').textContent = '';
  $('asrMain').hidden = true;
  $('asrDone').hidden = false;
  const list = $('asrDoneList');
  list.innerHTML = '';
  $('asrAgain').hidden = true;
  if (rs.mode === 'srs') {
    $('asrDoneTitle').textContent = 'Révision terminée';
    $('asrDoneText').textContent = rs.done
      ? plural(rs.done, 'réponse enregistrée', 'réponses enregistrées') + '. Plus aucune astuce à revoir pour l\'instant.'
      : 'Plus aucune astuce à revoir pour l\'instant.';
  } else {
    $('asrDoneTitle').textContent = rs.mode === 'test' ? 'Test terminé' : 'Révision d\'avant l\'épreuve terminée';
    const n = [0, 0, 0];
    rs.results.forEach((g) => { n[g - 1]++; });
    $('asrDoneText').textContent = n[2] + ' 🟢 · ' + n[1] + ' 🟠 · ' + n[0] + ' 🔴' +
      (rs.results.size ? ' (' + Math.round(n[2] / rs.results.size * 100) + ' % sues)' : '');
    // Rouges puis oranges, chacune avec un lien vers sa fiche.
    const toRedo = [...rs.results].filter(([, g]) => g < 3).sort((x, y) => x[1] - y[1]).map(([id]) => byId(id)).filter(Boolean);
    list.innerHTML = toRedo.map((a) => '<li><button type="button" class="as-item" data-open="' + escapeHtml(a.id) + '">' +
      '<span class="as-where">' + (rs.results.get(a.id) === 1 ? '🔴 ' : '🟠 ') + escapeHtml(paquetLabel(paquetOf(a))) + '</span>' +
      '<span class="as-trig">' + textHtml(a.declencheur) + '</span></button></li>').join('');
    typeset(list);
    if (toRedo.length) {
      $('asrAgain').hidden = false;
      $('asrAgain').onclick = () => startAstucesSession(shuffle(toRedo.slice()), { mode: rs.mode, label: rs.label.replace(/ · à refaire$/, '') + ' · à refaire' });
    }
  }
  $('asrDoneBack').focus();
}

function leave() {
  rs = null;
  route();
}

export function bindAstucesReview() {
  $('asrShow').addEventListener('click', show);
  $('asrCard').addEventListener('click', (e) => { if (!e.target.closest('a, button')) show(); });
  $('asrFav').addEventListener('click', toggleFavori);
  $('asrGrade').addEventListener('click', (e) => {
    const b = e.target.closest('[data-g]');
    if (b) grade(Number(b.dataset.g));
  });
  $('asrQuit').addEventListener('click', leave);
  $('asrDoneBack').addEventListener('click', leave);
  // Fiche d'une astuce du bilan : ouverte par js/astuces.js (évite une dépendance circulaire).
  $('asrDoneList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-open]');
    if (b) { rs = null; document.dispatchEvent(new CustomEvent('astuce-open', { detail: b.dataset.open })); }
  });
  document.addEventListener('keydown', (e) => {
    if (!rs || $('view-asrevue').hidden || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.matches && e.target.matches('input, textarea, select')) return;
    if (e.key === 'Escape') { e.preventDefault(); leave(); return; }
    if (!$('asrDone').hidden) return;
    if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleFavori(); return; }
    if (e.key === ' ') {
      e.preventDefault();
      if (!rs.shown) show(); else grade(3);
    } else if (rs.shown && ['1', '2', '3'].includes(e.key)) {
      e.preventDefault();
      grade(Number(e.key));
    }
  });
}
