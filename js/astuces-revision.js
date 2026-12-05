// Onglet Astuces : révision espacée. Recto : déclencheur ; verso : réflexe et exemple.
// Trois boutons : Raté, Hésité, Instantané (notes FSRS 1, 2, 3 de js/scheduler.js).
// Une astuce encore en apprentissage revient dans la session quand son heure arrive.
import { $, renderFace, toast, setStatus, plural, showView, route } from './ui.js?v=20261205225136';
import { ast, paquetOf, paquetLabel, typeInfo, dueTime, gradePreviews, recordGrade, LEARN_AHEAD } from './astuces-data.js?v=20261205225136';

let rs = null; // session : { queue: [id], done, cur, shown, shownAt, busy }

const byId = (id) => ast.items.find((a) => a.id === id);

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export function startAstucesReview(items, label) {
  if (!items.length) { toast('Aucune astuce à revoir pour l\'instant.'); return; }
  rs = { queue: shuffle(items.map((a) => a.id)), done: 0, cur: null, shown: false, shownAt: 0, busy: false };
  $('asrLabel').textContent = label;
  $('asrMain').hidden = false;
  $('asrDone').hidden = true;
  showView('asrevue');
  next();
}

// Prochaine astuce : la première déjà due, sinon celle en apprentissage qui revient le plus tôt
// (au plus 20 minutes d'avance). null quand il n'y a plus rien à revoir.
function pick() {
  const now = Date.now();
  rs.queue = rs.queue.filter((id) => { const a = byId(id); return a && !a.a_completer; });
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

function next() {
  const a = pick();
  if (!a) { finish(); return; }
  rs.cur = a.id;
  rs.shown = false;
  const t = typeInfo(a.type_erreur);
  $('asrTag').textContent = paquetLabel(paquetOf(a)) + (t ? ' · ' + t.sigle + ' (' + t.nom + ')' : '');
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
  const delays = gradePreviews(a);
  $('asrGrade').querySelectorAll('.g').forEach((b, i) => { b.querySelector('small').textContent = delays[i]; });
  $('asrBack').hidden = false;
  $('asrShow').hidden = true;
  $('asrGrade').hidden = false;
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
    const { row, logged } = await recordGrade(a, g, Date.now() - rs.shownAt);
    if (!logged) toast('Note enregistrée, mais pas dans l\'historique.');
    if (row.srs && row.srs.state !== 'review') rs.queue.push(row.id); // revient plus tard dans la session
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

function finish() {
  $('asrMain').hidden = true;
  $('asrDone').hidden = false;
  $('asrDoneText').textContent = rs.done
    ? plural(rs.done, 'réponse enregistrée', 'réponses enregistrées') + '. Plus aucune astuce à revoir pour l\'instant.'
    : 'Plus aucune astuce à revoir pour l\'instant.';
  $('asrDoneBack').focus();
}

function leave() {
  rs = null;
  route();
}

export function bindAstucesReview() {
  $('asrShow').addEventListener('click', show);
  $('asrCard').addEventListener('click', (e) => { if (!e.target.closest('a')) show(); });
  $('asrGrade').addEventListener('click', (e) => {
    const b = e.target.closest('[data-g]');
    if (b) grade(Number(b.dataset.g));
  });
  $('asrQuit').addEventListener('click', leave);
  $('asrDoneBack').addEventListener('click', leave);
  document.addEventListener('keydown', (e) => {
    if (!rs || $('view-asrevue').hidden || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.matches && e.target.matches('input, textarea, select')) return;
    if (e.key === 'Escape') { e.preventDefault(); leave(); return; }
    if (!$('asrDone').hidden) return;
    if (e.key === ' ') {
      e.preventDefault();
      if (!rs.shown) show(); else grade(3);
    } else if (rs.shown && ['1', '2', '3'].includes(e.key)) {
      e.preventDefault();
      grade(Number(e.key));
    }
  });
}
