// Calcul et envoi des rappels (révision, série, confirmation, test) pour UN compte.
// Partagé par tools/notify.mjs (fichiers, ancien workflow GitHub) et server/notify.mjs (serveur, Supabase).
// Ne lit ni n'écrit rien lui-même : on lui donne la configuration, l'état et une fonction qui charge les données.
import crypto from 'node:crypto';
import { sendPush } from './webpush.mjs';

export const SUBJECT = 'https://sneaqix.github.io/flashcards/';
const CATCH_UP_H = 3; // une exécution en retard rattrape le rappel jusqu'à 3 h après l'heure choisie

const plural = (n, one, many) => n + ' ' + (n > 1 ? many : one);
const epKey = (ep) => crypto.createHash('sha1').update(ep).digest('hex').slice(0, 12);

export function normalizeState(state) {
  state = state || {};
  state.sent = state.sent || {};
  state.confirmed = state.confirmed || {};
  state.gone = state.gone || {};
  state.log = Array.isArray(state.log) ? state.log : [];
  return state;
}

// cfg : notifications/config.json · state : notifications/state.json (modifié sur place)
// loadData() → { index, deck(file), progress, agenda } : appelé seulement si un rappel est dû.
// onGone(id, device) : abonnement expiré (404 / 410).
// Renvoie true si l'état a changé.
// Cartes du jour d'un compte, calculées exactement comme dans l'appli (file du jour + préparation
// des DS et colles du calendrier). Utilisé par les rappels et par le résumé pour dell-dashboard.
export async function computeToday(data, day) {
  const S = await import('../js/store.js');
  day = day || S.today();
  const index = data.index || { matieres: [] };
  const loadChapters = () => index.matieres.flatMap((m) => m.chapitres.map((file) => {
    const d = data.deck(file);
    return d && { id: d.id, nom: d.nom, cartes: d.cartes || [], matiere: m.id, matiereNom: m.nom };
  }).filter(Boolean));
  const progress = S.normalize(data.progress);
  const inactive = new Set(progress.settings.inactive || []);
  const chapters = loadChapters().filter((c) => !inactive.has(c.id));
  const matNames = new Map(chapters.map((c) => [c.matiere, c.matiereNom]));
  const allChapters = loadChapters();
  const byId = new Map(allChapters.map((c) => [c.id, c]));
  const agendaData = data.agenda || { items: [] };
  const exams = (agendaData.items || []).filter((it) => !it.done && (it.type === 'ds' || it.type === 'colle') && it.date);
  const off = new Set(Array.isArray(progress.settings.dailyOff) ? progress.settings.dailyOff : ['francais']);
  const q = S.dailyWithExams(progress, chapters.filter((c) => !off.has(c.matiere)), exams, byId);
  const bySubject = {};
  q.items.forEach((it) => {
    const m = it.chapter.matiere;
    bySubject[m] = bySubject[m] || { total: 0, fresh: 0 };
    bySubject[m].total++;
    if (it.kind === 'new') bySubject[m].fresh++;
  });
  const subjects = Object.entries(bySubject).filter(([, v]) => v.total > 0).sort((a, b) => b[1].total - a[1].total)
    .map(([m, v]) => ({ id: m, name: matNames.get(m) || m, total: v.total, fresh: v.fresh }));
  const total = subjects.reduce((n, x) => n + x.total, 0);
  const fresh = subjects.reduce((n, x) => n + x.fresh, 0);
  const reviewedToday = S.dayTotals(progress, day).r > 0;
  let i = reviewedToday ? 0 : 1, serie = 0;
  while (S.dayTotals(progress, S.addDays(day, -i)).r > 0) { serie++; i++; }
  return { day, total, fresh, reviewedToday, serie, subjects, reviewedCount: S.dayTotals(progress, day).r };
}

export async function runReminders({ cfg, jwk, state, loadData, dry = false, event = 'schedule', log = console.log, onGone = null, who = '', hour = null }) {
  if (cfg.tz) process.env.TZ = cfg.tz; // avant tout calcul de date
  const S = await import('../js/store.js');
  normalizeState(state);
  const before = JSON.stringify(state);
  const day = S.today();
  const p = who ? who + ' · ' : '';

  const settings = { revision: { on: true, hour: 18 }, serie: { on: true, hour: 21 }, ...(cfg.settings || {}) };
  const devices = Object.entries(cfg.devices || {})
    .filter(([, d]) => d && d.on && d.sub && d.sub.endpoint && state.gone[d.sub.endpoint] == null);
  const hourNow = hour == null ? new Date().getHours() : hour; // hour : essai manuel (--hour)

  async function send(list, payload) {
    for (const [id, d] of list) {
      if (dry) { log(p + '[essai] ' + id + ' ' + JSON.stringify(payload)); continue; }
      try {
        const r = await sendPush(d.sub, payload, { jwk, subject: SUBJECT, topic: payload.tag });
        log(p + id + ' ' + payload.tag + ' → ' + r.status + ' ' + r.text.slice(0, 200));
        state.log = [...state.log, { at: new Date().toISOString(), id, tag: payload.tag, status: r.status, text: r.text.slice(0, 300) }].slice(-20);
        if (r.status === 404 || r.status === 410) {
          state.gone[d.sub.endpoint] = day;
          if (onGone) await onGone(id, d);
        }
      } catch (e) {
        log(p + id + ' ' + payload.tag + ' → erreur ' + e.message);
        state.log = [...state.log, { at: new Date().toISOString(), id, tag: payload.tag, error: String(e.message).slice(0, 300) }].slice(-20);
      }
    }
  }

  function due(kind) {
    const s = settings[kind];
    return s && s.on && state.sent[kind] !== day && hourNow >= s.hour && hourNow < s.hour + CATCH_UP_H;
  }
  const h = (n) => n + ' h';

  // Confirmation pour chaque nouvel abonnement.
  const fresh_devices = devices.filter(([, d]) => !state.confirmed[epKey(d.sub.endpoint)]);
  if (fresh_devices.length) {
    const parts = [];
    if (settings.revision.on) parts.push('cartes du jour à ' + h(settings.revision.hour));
    if (settings.serie.on) parts.push('série à ' + h(settings.serie.hour));
    await send(fresh_devices, {
      title: 'Notifications activées',
      body: parts.length ? 'Rappels : ' + parts.join(', ') + '.' : 'Aucun rappel choisi pour l\'instant.',
      tag: 'bienvenue', url: './#parametres',
    });
    if (!dry) fresh_devices.forEach(([, d]) => { state.confirmed[epKey(d.sub.endpoint)] = day; });
  }

  if (cfg.test && cfg.test !== state.test) {
    if (!dry) state.test = cfg.test;
    await send(devices, { title: 'Notification de test', body: 'Les rappels arrivent bien sur cet appareil.', tag: 'test', url: './#parametres' });
  }

  const needRevision = due('revision'), needSerie = due('serie');
  let summary = 'aucun rappel dû';
  if (!devices.length) {
    // Comme avant : le rappel du jour compte comme passé, même sans appareil (rien à calculer).
    if (!dry) { if (needRevision) state.sent.revision = day; if (needSerie) state.sent.serie = day; }
    summary = 'aucun appareil abonné';
  } else if (needRevision || needSerie) {
    // ---------- Cartes du jour (comme dans l'appli) ----------
    const data = await loadData();
    const { total, fresh, reviewedToday, serie, subjects } = await computeToday(data, day);
    const detail = subjects.map((x) => x.name + ' ' + x.total).join(' · ');

    if (needRevision) {
      if (!dry) state.sent.revision = day;
      if (total > 0) {
        await send(devices, {
          title: plural(total, 'carte à réviser', 'cartes à réviser') + (fresh ? ' (dont ' + plural(fresh, 'nouvelle', 'nouvelles') + ')' : ''),
          body: detail,
          tag: 'revision', url: './#reviser',
        });
      } else log(p + 'Rien à réviser aujourd\'hui.');
    }

    if (needSerie) {
      if (!dry) state.sent.serie = day;
      if (!reviewedToday && (total > 0 || serie > 0)) {
        await send(devices, {
          title: serie > 0 ? 'Ta série de ' + plural(serie, 'jour', 'jours') + ' est en jeu' : 'Pas encore de révision aujourd\'hui',
          body: (serie > 0 ? 'Tu n\'as pas encore révisé aujourd\'hui. ' : '') + (total > 0 ? plural(total, 'carte t\'attend', 'cartes t\'attendent') + '.' : 'Quelques cartes suffisent.'),
          tag: 'serie', url: './#reviser',
        });
      } else log(p + 'Série : rien à rappeler.');
    }
    summary = 'à réviser ' + total + ' | révisé aujourd\'hui ' + reviewedToday + ' | série ' + serie;
  }

  log(p + day + ' ' + hourNow + ' h | ' + summary + ' | appareils ' + devices.length + ' | évènement ' + event);
  const changed = JSON.stringify(state) !== before;
  if (changed) state.updated = Date.now();
  return changed;
}
