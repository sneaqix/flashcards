// Retour par glissement depuis le bord gauche, sur téléphone dans l'appli de l'écran d'accueil
// (iOS n'y propose aucun geste retour). La page suit le doigt ; au-delà d'un tiers de l'écran
// (ou d'un geste rapide), on fait ce que ferait le bouton Retour de la page affichée.
import { $, goTab, currentTab } from './ui.js?v=20261210000107';

const EDGE = 24;          // largeur de la zone de départ, en pixels
// Vues secondaires : leur bouton Retour.
const BACK = {
  carte: 'editBack', lecteur: 'lecBack', docform: 'dfBack', carnet: 'cnBack', entree: 'enBack',
  session: 'quit', done: 'back', assoc: 'assocQuit', import: 'impBack', tache: 'tkBack',
  astuce: 'asfBack', asmode: 'asmBack', ascchat: 'ascBack', edt: 'edtBack',
};
// Pages rangées dans « Plus » : retour à l'onglet d'où l'on venait.
const MORE = ['cartes', 'stats', 'notes', 'classe', 'parametres'];

const visited = [];
function trackTab() {
  const t = currentTab();
  if (visited.length >= 2 && visited[visited.length - 2] === t) visited.pop();
  else if (visited[visited.length - 1] !== t) visited.push(t);
}

const phone = () => matchMedia('(max-width: 899px)').matches;
const standalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
function enabled() {
  let test = false;
  try { test = localStorage.getItem('fc.edgeSwipe') === '1'; } catch (e) { /* rien */ }
  return phone() && (standalone() || test);
}

// Action de retour pour la vue affichée, ou null s'il n'y en a pas (onglets principaux).
function backAction() {
  const view = document.querySelector('.view:not([hidden])');
  if (!view) return null;
  const name = view.id.replace('view-', '');
  if (name === 'asrevue') {
    const done = $('asrDoneBack');
    const btn = done && done.offsetParent ? done : $('asrQuit');
    return { view, run: () => btn.click() };
  }
  if (BACK[name]) {
    const btn = $(BACK[name]);
    return btn ? { view, run: () => btn.click() } : null;
  }
  const inMore = MORE.includes(name) || (name === 'bachotage' && document.documentElement.classList.contains('astuces-on'));
  if (!inMore) return null;
  return {
    view,
    run: () => {
      if (visited.length >= 2) history.back();
      else goTab('reviser');
    },
  };
}

let g = null; // geste en cours

// Vrai si ce toucher appartient au glissement retour (les autres gestes horizontaux l'ignorent).
export function edgeTouch(e) {
  return !!(g && g.started) || (enabled() && e.touches && e.touches.length === 1 && e.touches[0].clientX < EDGE && !!backAction());
}

function reset(view, animate) {
  view.style.transition = animate ? 'transform .2s ease-out' : '';
  view.style.transform = '';
  setTimeout(() => { view.style.transition = ''; view.classList.remove('edge-drag'); }, animate ? 220 : 0);
}

export function bindEdgeBack() {
  trackTab();
  window.addEventListener('hashchange', trackTab);
  window.addEventListener('touchstart', (e) => {
    g = null;
    if (!enabled() || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (t.clientX >= EDGE || e.target.closest('input, textarea, select, .lec-pages.drawing')) return;
    const act = backAction();
    if (!act) return;
    g = { x: t.clientX, y: t.clientY, t: Date.now(), act, started: false, dx: 0 };
  }, { passive: true, capture: true });

  window.addEventListener('touchmove', (e) => {
    if (!g) return;
    const t = e.touches[0];
    const dx = t.clientX - g.x, dy = t.clientY - g.y;
    if (!g.started) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { g = null; return; } // défilement vertical
      if (dx < 8) return;
      g.started = true;
      g.act.view.classList.add('edge-drag');
    }
    e.preventDefault();
    g.dx = Math.max(0, dx);
    g.act.view.style.transform = 'translateX(' + g.dx + 'px)';
  }, { passive: false, capture: true });

  const end = () => {
    if (!g) return;
    const cur = g;
    g = null;
    if (!cur.started) return;
    const w = window.innerWidth;
    const speed = cur.dx / Math.max(1, Date.now() - cur.t);
    const view = cur.act.view;
    if (cur.dx > w / 3 || (cur.dx > 60 && speed > 0.5)) {
      view.style.transition = 'transform .18s ease-out';
      view.style.transform = 'translateX(' + w + 'px)';
      setTimeout(() => { reset(view, false); cur.act.run(); }, 180);
    } else {
      reset(view, true);
    }
  };
  window.addEventListener('touchend', end, { capture: true });
  window.addEventListener('touchcancel', end, { capture: true });
}
