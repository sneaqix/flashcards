// Synchronisation Skolengo faite par le serveur de la classe (table sync_runs) : bouton « Actualiser »
// des pages Notes et Emploi du temps, et ligne d'état « Dernière mise à jour : il y a X min ».
// Le bouton n'existe que pour les comptes dont l'ENT est connecté (Réglages › Mon ENT) ; la base refuse aussi
// la demande aux autres comptes (request_sync) et impose 5 minutes entre deux actualisations.
import { $, state, toast } from './ui.js?v=20261209205248';
import { entStatus, entConnected, entExpired } from './entlink.js?v=20261209205248';

let runs = null;          // dernières synchronisations (les plus récentes d'abord)
let stopWatch = null;
let pollTimer = null;
let tick = null;
const reloaders = new Set(); // pages à relire quand une synchronisation se termine

export function canRefreshEnt() {
  return !!(state.gh && state.gh.kind === 'supabase' && entConnected());
}

// Un passage « en cours » depuis plus de 20 minutes a été interrompu (le serveur le signalera au passage suivant).
const STALE = 20 * 60000;
function active() {
  return (runs || []).find((r) => (r.statut === 'en_attente' || r.statut === 'en_cours') && Date.now() - new Date(r.started_at || r.created_at).getTime() < STALE) || null;
}

function ago(t) {
  const min = Math.floor((Date.now() - new Date(t).getTime()) / 60000);
  if (min < 1) return 'à l\'instant';
  if (min < 60) return 'il y a ' + min + ' min';
  const h = Math.floor(min / 60);
  if (h < 24) return 'il y a ' + h + ' h' + (min % 60 ? ' ' + String(min % 60).padStart(2, '0') : '');
  return 'le ' + new Date(t).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

// Texte d'état ; null quand il n'y a rien à dire (autre compte, pas encore de passage du serveur).
export function entSyncText() {
  if (entExpired()) return { text: 'Ta connexion à Mon Bureau Numérique a expiré : reconnecte-la dans Réglages › Mon ENT.', busy: false, error: true };
  if (!canRefreshEnt() || !runs) return null;
  const cur = active();
  const ok = runs.find((r) => r.statut === 'terminé');
  const last = runs.find((r) => r.statut === 'terminé' || r.statut === 'erreur');
  const parts = [];
  if (ok) parts.push('Dernière mise à jour : ' + ago(ok.finished_at) + '.');
  if (cur) parts.push(cur.statut === 'en_cours' ? 'Actualisation en cours…' : 'Actualisation demandée, en attente du serveur…');
  else if (last && last.statut === 'erreur') parts.push('Dernier essai ' + ago(last.finished_at) + ' : ' + (last.erreur || 'échec'));
  return parts.length ? { text: parts.join(' '), busy: !!cur, error: !cur && !!last && last.statut === 'erreur' } : null;
}

function paint() {
  const t = entSyncText();
  for (const id of ['notesSync', 'edtSync']) {
    const el = $(id);
    if (!el) continue;
    el.hidden = !t;
    el.textContent = t ? t.text : '';
    el.className = 'edt-state ent-sync' + (t && t.busy ? ' busy' : '') + (t && t.error ? ' warn' : '');
  }
  for (const id of ['notesRefresh', 'edtRefresh']) {
    const b = $(id);
    if (!b) continue;
    b.hidden = !canRefreshEnt();
    b.disabled = !!active();
  }
}

async function load() {
  await entStatus();
  if (!canRefreshEnt()) { runs = null; return; }
  try { runs = await state.gh.syncRuns(); } catch (e) { console.warn('État de la synchronisation non lu', e); }
}

function stop() {
  if (stopWatch) { stopWatch(); stopWatch = null; }
  clearInterval(pollTimer); pollTimer = null;
}

// Suit les passages du serveur tant qu'une synchronisation est en cours (Realtime, et relecture de secours).
function follow() {
  if (stopWatch || !active()) return;
  const before = active().id;
  const check = async () => {
    await load();
    paint();
    if (active()) return;
    stop();
    const r = (runs || []).find((x) => x.id === before);
    if (r && r.statut === 'terminé') toast('Notes, devoirs et emploi du temps à jour.');
    else if (r && r.statut === 'erreur') toast('Actualisation impossible : ' + (r.erreur || 'erreur du serveur'));
    for (const f of reloaders) { try { await f(); } catch (e) { console.warn(e); } }
  };
  stopWatch = state.gh.watchRows('sync_runs', '*', 'user_id=eq.' + state.gh.userId, check);
  pollTimer = setInterval(check, 20000);
}

// À l'ouverture d'une page : lit l'état, le tient à jour chaque minute, et suit un passage en cours.
// reload : relit les données de la page quand une synchronisation se termine.
export async function showEntSync(reload) {
  if (reload) reloaders.add(reload);
  paint();
  await load();
  paint();
  if (!canRefreshEnt()) return;
  follow();
  if (!tick) tick = setInterval(() => { if (!document.hidden) paint(); }, 60000);
}

export async function requestEntSync() {
  if (!canRefreshEnt()) return;
  for (const id of ['notesRefresh', 'edtRefresh']) if ($(id)) $(id).disabled = true;
  try {
    await state.gh.rpc('request_sync');
    await load();
    paint();
    follow();
  } catch (e) {
    toast(e.message || 'Actualisation impossible.');
    paint();
  }
}

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !canRefreshEnt() || !runs) return;
  await load();
  paint();
  follow();
});
