#!/usr/bin/env node
// Notifications web envoyées par le serveur, pour tous les comptes Supabase.
//
//   node server/notify.mjs reminders [--user <uuid> | --username <identifiant>] [--event schedule|config] [--hour H] [--dry]
//       Rappels de révision et de série, confirmation d'un nouvel abonnement, test.
//       Lancé chaque heure par flashcards-notify.timer, et par pdf-worker.py dès qu'un compte
//       change ses réglages (--user, --event config). --hour H : essai manuel comme s'il était H heures.
//   node server/notify.mjs job <id du pdf_job> [--dry]
//       « Cartes générées » ou « Échec de la génération » pour l'auteur du PDF (lancé par pdf-worker.py).
//   node server/notify.mjs test <identifiant>      notification de test sur les appareils d'un compte
//   node server/notify.mjs push <uuid> '<json>'    notification { title, body, tag, url } (server/skolengo-sync.mjs)
//   node server/notify.mjs pubkey                  clé publique VAPID (à mettre dans js/notifs.js)
//   node server/notify.mjs dashboard [--dry]        résumé des cartes du jour pour dell-dashboard (aussi fait à chaque « reminders »)
//
// Abonnements : document notifications/config.json de chaque compte (table docs), écrit par le site.
// État : notifications/state.json (rappels déjà envoyés, abonnements expirés), écrit ici.
// Configuration : ~/.config/flashcards-worker/.env (chmod 600), jamais dans le dépôt :
//   SUPABASE_URL=https://xxxx.supabase.co
//   SUPABASE_SECRET_KEY=sb_secret_...
//   VAPID_PRIVATE_JWK={"kty":"EC","crv":"P-256","x":"…","y":"…","d":"…"}
// Lancer avec flock (voir server/flashcards-notify.service) : une seule exécution à la fois.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runReminders, normalizeState, computeToday, SUBJECT } from '../tools/reminders.mjs';
import { sendPush } from '../tools/webpush.mjs';

const CONFIG = 'notifications/config.json';
const STATE = 'notifications/state.json';

// ---------- Configuration ----------
function loadEnv() {
  const file = process.env.FC_WORKER_ENV || path.join(os.homedir(), '.config/flashcards-worker/.env');
  if (!fs.existsSync(file)) fail('Fichier de configuration absent : ' + file);
  if (fs.statSync(file).mode & 0o077) fail(file + ' est lisible par d\'autres comptes : lance « chmod 600 ' + file + ' ».');
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const i = t.indexOf('=');
    env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  const url = (env.SUPABASE_URL || '').replace(/\/+$/, '');
  if (!url.startsWith('https://') || !env.SUPABASE_SECRET_KEY) fail('SUPABASE_URL et SUPABASE_SECRET_KEY sont obligatoires dans ' + file);
  let jwk = null;
  try { jwk = JSON.parse(env.VAPID_PRIVATE_JWK || ''); } catch (e) { /* vérifié ci-dessous */ }
  if (!jwk || jwk.kty !== 'EC' || !jwk.d || !jwk.x || !jwk.y) fail('VAPID_PRIVATE_JWK absente ou invalide dans ' + file + ' (JSON sur une seule ligne).');
  return { url, key: env.SUPABASE_SECRET_KEY, jwk, dashboardAccount: process.env.DASHBOARD_ACCOUNT || env.DASHBOARD_ACCOUNT || '' };
}
function fail(msg) { console.error('ERREUR ' + msg); process.exit(2); }

const ENV = loadEnv();
const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const dry = args.includes('--dry');

// ---------- API Supabase ----------
async function api(method, p, body, extra = {}) {
  const headers = { apikey: ENV.key, ...(ENV.key.startsWith('eyJ') ? { Authorization: 'Bearer ' + ENV.key } : {}), ...extra };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(ENV.url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  if (!res.ok) throw new Error(method + ' ' + p.split('?')[0] + ' : ' + res.status + ' ' + text.slice(0, 300));
  return text ? JSON.parse(text) : null;
}
const e = encodeURIComponent;

async function getDoc(uid, p) {
  const rows = await api('GET', '/rest/v1/docs?select=content,version&user_id=eq.' + uid + '&path=eq.' + e(p));
  return rows.length ? { content: rows[0].content, version: rows[0].version } : null;
}
// Écriture avec contrôle de version (comme le site) : false si le document a changé entre-temps.
async function putDoc(uid, p, content, version) {
  const now = new Date().toISOString();
  const rows = version == null
    ? await api('POST', '/rest/v1/docs?on_conflict=user_id,path', { user_id: uid, path: p, content, updated_at: now }, { Prefer: 'resolution=ignore-duplicates,return=representation' })
    : await api('PATCH', '/rest/v1/docs?user_id=eq.' + uid + '&path=eq.' + e(p) + '&version=eq.' + version,
      { content, version: version + 1, updated_at: now }, { Prefer: 'return=representation' });
  return rows.length > 0;
}
const parse = (doc, fallback) => { try { return doc ? JSON.parse(doc.content) : fallback; } catch (err) { return fallback; } };
const toText = (obj) => JSON.stringify(obj, null, 1) + '\n';

async function usernames(ids) {
  if (!ids.length) return new Map();
  const rows = await api('GET', '/rest/v1/profiles?select=id,username&id=in.(' + ids.join(',') + ')');
  return new Map(rows.map((r) => [r.id, r.username]));
}

// Abonnement expiré : on le retire du compte (l'appareil apparaît « désactivé », marqué expiré par state.gone).
async function removeDevice(uid, id, endpoint) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await getDoc(uid, CONFIG);
    const cfg = parse(doc, null);
    const cur = cfg && cfg.devices && cfg.devices[id];
    if (!cur || !cur.sub || cur.sub.endpoint !== endpoint) return; // déjà changé depuis l'appareil
    cfg.devices[id] = { name: cur.name, on: false, t: Date.now() };
    if (await putDoc(uid, CONFIG, toText(cfg), doc.version)) { console.log('Abonnement expiré supprimé :', id); return; }
  }
  console.log('Abonnement expiré non supprimé (modifié en même temps) :', id);
}

async function saveState(uid, state, version) {
  if (dry) return;
  if (!(await putDoc(uid, STATE, toText(state), version))) console.log('État non enregistré (modifié en même temps).');
}

// Toutes les données utiles d'un compte : paquets, progression, agenda.
async function loadAccountData(uid) {
  const docs = new Map();
  for (let offset = 0; ; offset += 1000) {
    const page = await api('GET', '/rest/v1/docs?select=path,content&user_id=eq.' + uid
      + '&or=(path.like.decks/*,path.in.(progress.json,agenda.json))&order=path&limit=1000&offset=' + offset);
    page.forEach((r) => docs.set(r.path, r.content));
    if (page.length < 1000) break;
  }
  const json = (p, fb = null) => { try { return docs.has(p) ? JSON.parse(docs.get(p)) : fb; } catch (err) { return fb; } };
  return { index: json('decks/index.json', { matieres: [] }), deck: (f) => json('decks/' + f), progress: json('progress.json'), agenda: json('agenda.json', { items: [] }) };
}

// ---------- Résumé pour dell-dashboard ----------
// Si DASHBOARD_ACCOUNT=<identifiant> est dans ~/.config/flashcards-worker/.env, chaque passage écrit
// les cartes du jour de CE compte seulement dans ~/.cache/flashcards-notify/dashboard.json (chmod 600).
// Le tableau de bord lit ce fichier : aucun accès Supabase de son côté.
const DASHBOARD_FILE = process.env.FC_DASHBOARD_FILE || path.join(os.homedir(), '.cache/flashcards-notify/dashboard.json');
async function writeDashboard() {
  const username = (ENV.dashboardAccount || '').toLowerCase();
  if (!username) return;
  const p = await api('GET', '/rest/v1/profiles?select=id&username=eq.' + e(username));
  if (!p.length) { console.log('Résumé dashboard : compte introuvable : ' + username); return; }
  const r = await computeToday(await loadAccountData(p[0].id));
  const out = { at: new Date().toISOString(), username, ...r };
  if (dry) { console.log('[essai] résumé dashboard', JSON.stringify(out)); return; }
  fs.mkdirSync(path.dirname(DASHBOARD_FILE), { recursive: true, mode: 0o700 });
  const tmp = DASHBOARD_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
  fs.renameSync(tmp, DASHBOARD_FILE);
  console.log('Résumé dashboard : ' + r.total + ' carte(s) à revoir pour ' + username);
}

// ---------- Rappels ----------
async function reminders() {
  let only = opt('--user');
  if (opt('--username')) {
    const p = await api('GET', '/rest/v1/profiles?select=id&username=eq.' + e(opt('--username').toLowerCase()));
    if (!p.length) fail('compte introuvable : ' + opt('--username'));
    only = p[0].id;
  }
  if (only && !/^[0-9a-f-]{36}$/.test(only)) fail('identifiant de compte invalide');
  const hour = opt('--hour') == null ? null : Number(opt('--hour'));
  if (hour != null && !(Number.isInteger(hour) && hour >= 0 && hour <= 23)) fail('--hour : un nombre de 0 à 23');
  const event = opt('--event') || 'schedule';
  const rows = await api('GET', '/rest/v1/docs?select=user_id,content,version&path=eq.' + e(CONFIG) + (only ? '&user_id=eq.' + only : ''));
  const names = await usernames(rows.map((r) => r.user_id));
  let errors = 0;
  for (const row of rows) {
    const uid = row.user_id;
    const who = names.get(uid) || uid.slice(0, 8);
    try {
      const cfg = parse(row, null);
      if (!cfg) { console.log(who + ' · réglages illisibles, ignoré'); continue; }
      cfg.devices = cfg.devices || {};
      const stDoc = await getDoc(uid, STATE);
      const state = normalizeState(parse(stDoc, {}));
      const changed = await runReminders({
        cfg, jwk: ENV.jwk, state, dry, event, who, hour,
        onGone: (id, d) => (dry ? null : removeDevice(uid, id, d.sub.endpoint)),
        loadData: () => loadAccountData(uid),
      });
      if (changed) await saveState(uid, state, stDoc ? stDoc.version : null);
    } catch (err) {
      errors++;
      console.error(who + ' · ERREUR ' + err.message);
    }
  }
  console.log('Comptes traités :', rows.length, '· erreurs :', errors, dry ? '(essai, rien envoyé)' : '');
  // Passage horaire normal (pas un --user ponctuel) : résumé pour dell-dashboard.
  if (!only) {
    try { await writeDashboard(); } catch (err) { errors++; console.error('Résumé dashboard · ERREUR ' + err.message); }
  }
  if (errors) process.exitCode = 1;
}

// Envoi d'une notification à tous les appareils actifs d'un compte (cartes générées, test).
async function sendToUser(uid, payload, sendOpts = {}) {
  const cfg = parse(await getDoc(uid, CONFIG), null);
  const stDoc = await getDoc(uid, STATE);
  const state = normalizeState(parse(stDoc, {}));
  const devices = Object.entries((cfg && cfg.devices) || {})
    .filter(([, d]) => d && d.on && d.sub && d.sub.endpoint && state.gone[d.sub.endpoint] == null);
  if (!devices.length) { console.log('Aucun appareil abonné : rien envoyé.'); return; }
  let goneAny = false;
  for (const [id, d] of devices) {
    if (dry) { console.log('[essai]', id, JSON.stringify(payload)); continue; }
    try {
      const r = await sendPush(d.sub, payload, { jwk: ENV.jwk, subject: SUBJECT, ...sendOpts });
      console.log(id, payload.tag, '→', r.status, r.text.slice(0, 200));
      state.log = [...state.log, { at: new Date().toISOString(), id, tag: payload.tag, status: r.status, text: r.text.slice(0, 300) }].slice(-20);
      if (r.status === 404 || r.status === 410) {
        state.gone[d.sub.endpoint] = new Date().toISOString().slice(0, 10);
        goneAny = true;
        await removeDevice(uid, id, d.sub.endpoint);
      }
    } catch (err) {
      console.log(id, payload.tag, '→ erreur', err.message);
      state.log = [...state.log, { at: new Date().toISOString(), id, tag: payload.tag, error: String(err.message).slice(0, 300) }].slice(-20);
    }
  }
  if (!dry) { state.updated = Date.now(); await saveState(uid, state, stDoc ? stDoc.version : null); }
  if (goneAny) console.log('Abonnement(s) expiré(s) retiré(s).');
}

// ---------- Cartes générées ----------
async function deckName(uid, d, titre) {
  if (d.dest === 'old') {
    if (d.chapNom) return d.chapNom;
    // Demandes faites avant l'ajout de chapNom : on cherche le chapitre dans les cartes du compte.
    const rows = await api('GET', '/rest/v1/docs?select=content&user_id=eq.' + uid + '&path=like.decks/*&path=neq.decks/index.json&limit=1000');
    for (const r of rows) {
      try { const c = JSON.parse(r.content); if (c.id === d.chap) return c.nom; } catch (err) { /* ignoré */ }
    }
  }
  return d.newName || titre || '';
}

async function job() {
  const id = args[1];
  if (!/^[0-9a-f-]{36}$/.test(id || '')) fail('identifiant de demande invalide');
  const rows = await api('GET', '/rest/v1/pdf_jobs?select=user_id,statut,nom_fichier,nb_cartes,erreur,destination,titre:resultat->>titre&id=eq.' + id);
  if (!rows.length) fail('demande introuvable : ' + id);
  const j = rows[0];
  const plural = (n, one, many) => n + ' ' + (n > 1 ? many : one);
  let payload;
  if (j.statut === 'terminé') {
    const name = await deckName(j.user_id, j.destination || {}, j.titre);
    const n = j.nb_cartes || 0;
    payload = {
      title: plural(n, 'carte créée', 'cartes créées') + (name ? ' dans le paquet ' + name : ''),
      body: 'Touche pour les relire et les ajouter.',
    };
  } else if (j.statut === 'erreur') {
    payload = {
      title: 'Échec de la génération pour ' + j.nom_fichier,
      body: (j.erreur || 'Erreur inconnue.').slice(0, 200),
    };
  } else fail('demande pas encore terminée (' + j.statut + ')');
  payload.tag = 'pdf-' + id.slice(0, 8);
  payload.url = './#import';
  console.log('Demande', id, ':', payload.title);
  await sendToUser(j.user_id, payload, { ttl: 24 * 3600, urgency: 'high', topic: 'cartes' });
}

async function test() {
  const username = String(args[1] || '').toLowerCase();
  const rows = await api('GET', '/rest/v1/profiles?select=id&username=eq.' + e(username));
  if (!rows.length) fail('compte introuvable : ' + username);
  await sendToUser(rows[0].id, { title: 'Notification de test', body: 'Les rappels arrivent bien sur cet appareil.', tag: 'test', url: './#parametres' }, { topic: 'test' });
}

// Notification envoyée par un autre script du serveur (nouvelle note, nouveau devoir, ENT en échec).
async function push() {
  const uid = args[1];
  if (!/^[0-9a-f-]{36}$/.test(uid || '')) fail('identifiant de compte invalide');
  let p;
  try { p = JSON.parse(args[2] || ''); } catch (err) { fail('notification invalide (JSON attendu)'); }
  const payload = {
    title: String(p.title || '').slice(0, 120) || 'Flashcards',
    body: String(p.body || '').slice(0, 300),
    tag: String(p.tag || 'info').replace(/[^\w.~-]/g, '-').slice(0, 64),
    url: /^\.\/(#[a-z]+)?$/.test(p.url || '') ? p.url : './',
  };
  await sendToUser(uid, payload, { ttl: 3 * 24 * 3600, urgency: 'normal' });
}

function pubkey() {
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(ENV.jwk.x, 'base64url'), Buffer.from(ENV.jwk.y, 'base64url')]);
  console.log(pub.toString('base64url'));
}

const commands = { reminders, job, test, push, pubkey, dashboard: writeDashboard };
if (!commands[cmd]) fail('commande inconnue. Usage : reminders | dashboard | job <id> | test <identifiant> | push <uuid> <json> | pubkey');
try {
  await commands[cmd]();
} catch (err) {
  console.error('ERREUR ' + err.message);
  process.exitCode = 1;
}
