// Emploi du temps de Mon Bureau Numérique (Skolengo), récupéré par le serveur de la classe (server/skolengo-sync.mjs).
// L'appli lit edt/edt.json ; le jeton ENT reste sur le serveur.
import { matColor, PALETTE } from './agenda.js?v=20261129123311';
import { $, state, escapeHtml, canSync, setStatus, showView } from './ui.js?v=20261129123311';
import { showEntSync, requestEntSync, entSyncText } from './entsync.js?v=20261129123311';

const DATA = 'edt/edt.json';
const LS = 'fc.edt';
const DAYS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];

let edt = readLocal();
let monday = mondayOf(new Date());
let selDay = todayIdx();
let loading = null;

function readLocal() { try { return JSON.parse(localStorage.getItem(LS)) || null; } catch (e) { return null; } }
function saveLocal() { try { localStorage.setItem(LS, JSON.stringify(edt)); } catch (e) { /* plein */ } }
function mondayOf(d) { const x = new Date(d); x.setHours(12, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function todayIdx() { const d = new Date().getDay(); return d === 0 ? 0 : Math.min(5, d - 1); }
const hm = (s) => new Date(s).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const desk = matchMedia('(min-width: 900px)');

async function load() {
  if (!canSync()) return edt;
  if (loading) return loading;
  loading = (async () => {
    try {
      const f = await state.gh.getFile(state.config.dataRepo, DATA);
      if (f) { edt = JSON.parse(f.text); saveLocal(); }
    } catch (e) { console.warn('Emploi du temps non lu', e); }
    return edt;
  })();
  try { return await loading; } finally { loading = null; }
}

function thisWeek() {
  // Le dimanche, on montre directement la semaine qui commence.
  const now = new Date();
  monday = mondayOf(now.getDay() === 0 ? addDays(now, 1) : now);
  selDay = now.getDay() === 0 ? 0 : todayIdx();
}

async function reload() { await load(); if (!$('view-edt').hidden) render(); }

export async function openEdt() {
  thisWeek();
  showView('edt');
  render();
  showEntSync(reload);
  await load();
  if (!$('view-edt').hidden) render();
}

// TIPE : les heures « TX.INIT.PERSO.ENCAD. » qui se suivent forment un seul bloc nommé TIPE
// (salle et professeurs de la première heure), en bleu clair.
const isTipe = (l) => /TX\.?\s*INIT|TIPE/.test(plain(l.title));
function mergeTipe(list) {
  const out = [];
  list.forEach((l) => {
    if (!isTipe(l)) { out.push(l); return; }
    const prev = out[out.length - 1];
    if (prev && prev.tipe && new Date(l.start) - new Date(prev.end) <= 15 * 60000) {
      prev.end = l.end;
      prev.canceled = prev.canceled && l.canceled;
      return;
    }
    out.push({ ...l, title: 'TIPE', tipe: true, teachers: [...(l.teachers || [])] });
  });
  return out;
}

function lessonsOf(day) {
  const key = ymd(day);
  return mergeTipe(((edt && edt.lessons) || []).filter((l) => ymd(new Date(l.start)) === key)
    .sort((a, b) => a.start.localeCompare(b.start)));
}

// Couleur : celle de la matière de l'appli (Réglages › Couleurs des matières) quand le cours lui correspond,
// sinon celle de Mon Bureau Numérique.
const plain = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
const RULES = [[/SPORT|\bEPS\b/, null], [/MATH/, 'maths'], [/CHIM/, 'chimie'], [/PHYS/, 'physique'], [/INDUS|INGENIEUR|^S\.?I\.?$/, 'si'], [/ANGL/, 'anglais'], [/FRANC|PHILO/, 'francais']];
function subjectOf(title) {
  const t = plain(title);
  const own = state.matieres.find((m) => plain(m.nom) === t || plain(m.id) === t);
  if (own) return own.id;
  const r = RULES.find(([re, id]) => re.test(t) && (id === null || state.matieres.some((m) => m.id === id)));
  return r ? r[1] : null;
}
function colorOf(l) {
  if (l.tipe) return PALETTE.ciel;
  const id = l.mat || subjectOf(l.title);
  return id ? matColor(id) : (l.color || 'var(--accent)');
}

function inSourdine(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const wd = p.find((x) => x.type === 'weekday').value, h = Number(p.find((x) => x.type === 'hour').value);
  return wd === 'Sat' || wd === 'Sun' || (wd === 'Mon' && h < 7);
}

function lessonHtml(l) {
  const meta = [l.room, (l.teachers || []).join(', ')].filter(Boolean).map(escapeHtml).join(' · ');
  return '<li class="edt-lesson' + (l.canceled ? ' canceled' : '') + (l.colle ? ' colle' : '') + '" style="--c:' + escapeHtml(colorOf(l)) + '">' +
    '<span class="edt-time">' + hm(l.start) + '<br><small>' + hm(l.end) + '</small></span>' +
    '<span class="edt-body">' + (l.colle ? '<span class="edt-badge">Colle</span>' : '') + '<b>' + escapeHtml(l.title) + '</b>' + (l.canceled ? '<em> · annulé</em>' : '') +
    (meta ? '<small>' + meta + '</small>' : '') + '</span></li>';
}

function render() {
  const box = $('edtBody');
  const days = Array.from({ length: 6 }, (_, i) => addDays(monday, i));
  const sat = lessonsOf(days[5]).length > 0;
  const shown = sat ? days : days.slice(0, 5);
  const cur = Math.min(selDay, shown.length - 1); // le samedi n'apparaît que s'il y a cours
  $('edtWeek').textContent = 'Semaine du ' + monday.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });
  const todayKey = ymd(new Date());
  // Onglets des jours (téléphone)
  const tabs = $('edtDays');
  tabs.innerHTML = '';
  shown.forEach((d, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = (i === cur ? 'on' : '') + (ymd(d) === todayKey ? ' today' : '');
    b.innerHTML = '<span>' + DAYS[i].slice(0, 3) + '</span><b>' + d.getDate() + '</b>';
    b.setAttribute('aria-pressed', String(i === cur));
    b.setAttribute('aria-label', DAYS[i] + ' ' + d.getDate());
    b.addEventListener('click', () => { selDay = i; render(); });
    tabs.appendChild(b);
  });
  // Colonnes (ordinateur) ou jour choisi (téléphone)
  box.innerHTML = '';
  box.style.gridTemplateColumns = desk.matches ? 'repeat(' + shown.length + ', minmax(0, 1fr))' : '';
  (desk.matches ? shown.map((d, i) => [d, i]) : [[shown[cur], cur]]).forEach(([d, i]) => {
    const col = document.createElement('section');
    col.className = 'edt-day' + (ymd(d) === todayKey ? ' today' : '');
    const ls = lessonsOf(d);
    col.innerHTML = '<h2>' + DAYS[i] + ' ' + d.getDate() + '</h2>' +
      (ls.length ? '<ul>' + ls.map(lessonHtml).join('') + '</ul>' : '<p class="edt-none">Pas de cours</p>');
    box.appendChild(col);
  });
  // État
  const st = $('edtState');
  if (!edt || !edt.updated) {
    st.textContent = 'Pas encore d\'emploi du temps : il arrive avec la prochaine synchronisation du serveur de la classe.';
    st.className = 'edt-state warn';
  } else {
    const when = new Date(edt.updated).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    // Le week-end (du samedi au lundi 7 h), l'ENT est en « sourdine » : l'échec est normal, on ne l'affiche pas.
    // Un jeton expiré reste signalé, il faut agir.
    const err = edt.error && !(inSourdine() && !/jeton expir/i.test(edt.error)) ? edt.error : '';
    st.textContent = (err ? err + ' Dernière mise à jour réussie : ' : 'Mis à jour ') + when + '.';
    st.className = 'edt-state' + (err ? ' warn' : '');
  }
}

function step(n) { monday = addDays(monday, 7 * n); render(); }

// ---------- Réglages : état de la synchronisation (le jeton ENT est rangé sur le serveur de la classe) ----------
export async function renderEdtSettings() {
  const el = $('edtTokStatus');
  if (!el) return;
  await showEntSync();
  const t = entSyncText();
  const cur = edt && edt.updated ? 'Emploi du temps reçu le ' + new Date(edt.updated).toLocaleString('fr-FR') + (edt.error ? '. ' + edt.error : '.') : '';
  setStatus('edtTokStatus', t ? t.text : cur, (t && t.error) || (!t && edt && edt.error) ? 'error' : '');
}
export function edtSummary() {
  if (!edt || !edt.updated) return 'Non connecté';
  return edt.error ? 'À reconnecter' : 'Connecté · ' + ((edt.lessons || []).length) + ' cours';
}

export function bindEdt() {
  if (!$('view-edt')) return;
  $('agEdt').addEventListener('click', openEdt);
  $('edtBack').addEventListener('click', () => { showView('calendrier'); state.views.calendrier(); });
  $('edtPrev').addEventListener('click', () => step(-1));
  $('edtNext').addEventListener('click', () => step(1));
  $('edtToday').addEventListener('click', () => { thisWeek(); render(); });
  // Propriétaire du jeton ENT seulement : le serveur relance la synchronisation (js/entsync.js).
  $('edtRefresh').addEventListener('click', requestEntSync);
  desk.addEventListener('change', () => { if (!$('view-edt').hidden) render(); });
  // Glisser à gauche / à droite sur téléphone : jour suivant / précédent.
  let x0 = null;
  $('edtBody').addEventListener('touchstart', (e) => { x0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  $('edtBody').addEventListener('touchend', (e) => {
    if (x0 === null || desk.matches) return;
    const dx = e.changedTouches[0].clientX - x0;
    x0 = null;
    if (Math.abs(dx) < 60) return;
    const n = $('edtDays').children.length;
    if (dx < 0) { if (selDay < n - 1) selDay++; else { step(1); selDay = 0; } }
    else if (selDay > 0) selDay--; else { step(-1); selDay = n - 1; }
    render();
  });
}
