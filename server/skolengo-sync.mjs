#!/usr/bin/env node
// Synchronisation Skolengo (Mon Bureau Numérique) faite par le serveur de la classe, pour chaque compte qui a
// connecté son ENT (Réglages › Mon ENT). Aucun mot de passe ENT ne passe par ici : seulement des jetons.
//
//   node server/skolengo-sync.mjs run --all [--only <identifiant>] [--dry]     (minuteur, toutes les 4 heures)
//       Un compte à la fois, avec une pause entre chaque, pour ne pas surcharger l'ENT.
//   node server/skolengo-sync.mjs run --source manuel                         (bouton « Actualiser », connexion)
//       Traite les demandes en attente de la table sync_runs.
//   node server/skolengo-sync.mjs link                                        (retour du favori « Connexion ENT »)
//       Échange les codes de connexion reçus (table ent_links) contre les jetons, ici et nulle part ailleurs.
//   node server/skolengo-sync.mjs purge                                       (« Déconnecter mon ENT »)
//       Révoque les jetons chez MBN, retire du calendrier et du classeur ce qui venait de l'ENT.
//   node server/skolengo-sync.mjs keys            crée les clés manquantes dans .env, affiche la clé publique
//   node server/skolengo-sync.mjs migrate --username <identifiant>   reprend l'ancien jeton (skolengo.json)
//   node server/skolengo-sync.mjs status          comptes connectés (sans nom ni donnée personnelle)
//   Options : --dry (rien d'écrit ni envoyé, sauf le jeton s'il est renouvelé), --force-refresh.
//
// Sécurité :
//   - jetons et état des notifications chiffrés en AES-256-GCM (clé ENT_TOKEN_KEY, seulement dans .env),
//     liés au compte (un jeton recopié sur la ligne d'un autre compte ne se déchiffre pas) ;
//   - le code de connexion arrive chiffré par le navigateur (RSA-OAEP, clé privée ENT_LINK_PRIVATE_KEY) ;
//   - journaux : un repère anonyme par compte (#abc123) et des compteurs ; jamais de nom, de note ni de jeton.
//
// Fichiers (dossier ~/.config/flashcards-worker, chmod 600, jamais dans le dépôt) :
//   .env                          SUPABASE_URL, SUPABASE_SECRET_KEY, ENT_TOKEN_KEY, ENT_LINK_PRIVATE_KEY
//   skolengo-school.json          le lycée (adresse de connexion de MBN)
//   skolengo-share.json           { "from": "identifiant", "recipients": ["identifiant" | { "user": "...", "group": "3" }] }
//   skolengo-colloscope-groupes.json   { "3": [{ id, date, start, end, mat, teacher, room }] }
//   spool/                        jeton renouvelé pas encore enregistré dans Supabase (coupure réseau)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONF = process.env.FC_WORKER_DIR || path.join(os.homedir(), '.config/flashcards-worker');
const ENV_FILE = path.join(CONF, '.env');
const SCHOOL_FILE = path.join(CONF, 'skolengo-school.json');
const SHARE_FILE = path.join(CONF, 'skolengo-share.json');
const GROUPS_FILE = path.join(CONF, 'skolengo-colloscope-groupes.json');
const SPOOL = path.join(CONF, 'spool');
const OLD_TOKEN_FILE = path.join(CONF, 'skolengo.json');
const OLD_STATE_FILE = path.join(CONF, 'skolengo-state.json');
const NOTIFY_LOCK = path.join(os.homedir(), '.cache/flashcards-notify/lock');
const PAUSE_MS = 30000;          // entre deux comptes (minuteur)
const LEASE_MS = 15 * 60000;     // un passage bloque le compte au plus 15 minutes
const CONSENT_VERSION = 1;

const require = createRequire(path.join(HERE, 'package.json'));
const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const dry = args.includes('--dry');
const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function die(msg) { console.error('ERREUR ' + msg); process.exit(2); }

// ---------- Fichiers privés du serveur ----------
function checkPrivate(file) {
  if (fs.existsSync(file) && fs.statSync(file).mode & 0o077) die(file + ' est lisible par d\'autres comptes : lance « chmod 600 ' + file + ' ».');
}
function readEnvFile() {
  if (!fs.existsSync(ENV_FILE)) die('Fichier de configuration absent : ' + ENV_FILE);
  checkPrivate(ENV_FILE);
  const env = {};
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const i = t.indexOf('=');
    env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}
function loadEnv() {
  const env = readEnvFile();
  const url = (env.SUPABASE_URL || '').replace(/\/+$/, '');
  if (!url.startsWith('https://') || !env.SUPABASE_SECRET_KEY) die('SUPABASE_URL et SUPABASE_SECRET_KEY sont obligatoires dans ' + ENV_FILE);
  return { url, key: env.SUPABASE_SECRET_KEY, tokenKey: env.ENT_TOKEN_KEY || '', linkKey: env.ENT_LINK_PRIVATE_KEY || '' };
}
const readJson = (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; } };
// Écriture atomique, lisible seulement par ce compte.
function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, typeof value === 'string' ? value : JSON.stringify(value, null, 1) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

const ENV = loadEnv();

// ---------- Chiffrement ----------
let keyCache = null;
function KEYS() {
  if (keyCache) return keyCache;
  const raw = Buffer.from(ENV.tokenKey, 'base64');
  if (raw.length !== 32) die('ENT_TOKEN_KEY absente ou invalide dans ' + ENV_FILE + ' : lance « node server/skolengo-sync.mjs keys ».');
  const sub = (info) => Buffer.from(crypto.hkdfSync('sha256', raw, Buffer.alloc(0), info, 32));
  keyCache = { enc: sub('flashcards-ent chiffrement v1'), mac: sub('flashcards-ent empreinte v1') };
  return keyCache;
}
// kind : 'token' ou 'state'. Le compte et le type font partie du chiffrement (données associées).
function seal(uid, kind, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEYS().enc, iv);
  c.setAAD(Buffer.from('ent:' + kind + ':' + uid));
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final(), c.getAuthTag()]);
  return 'v1.' + iv.toString('base64') + '.' + ct.toString('base64');
}
function unseal(uid, kind, text) {
  const [v, ivb, ctb] = String(text || '').split('.');
  if (v !== 'v1' || !ivb || !ctb) throw new Error('format chiffré inconnu');
  const buf = Buffer.from(ctb, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', KEYS().enc, Buffer.from(ivb, 'base64'));
  d.setAAD(Buffer.from('ent:' + kind + ':' + uid));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8'));
}
const entRef = (sub) => crypto.createHmac('sha256', KEYS().mac).update('ent-sub:' + sub).digest('hex');
// Repère anonyme d'un compte dans les journaux.
const ref = (uid) => '#' + crypto.createHash('sha256').update('journal:' + uid).digest('hex').slice(0, 6);
function linkPrivateKey() {
  if (!ENV.linkKey) die('ENT_LINK_PRIVATE_KEY absente de ' + ENV_FILE + ' : lance « node server/skolengo-sync.mjs keys ».');
  return crypto.createPrivateKey({ key: Buffer.from(ENV.linkKey, 'base64'), format: 'der', type: 'pkcs8' });
}

// ---------- API Supabase (clé secrète) ----------
async function api(method, p, body, extra = {}) {
  const isBin = Buffer.isBuffer(body);
  const headers = { apikey: ENV.key, ...(ENV.key.startsWith('eyJ') ? { Authorization: 'Bearer ' + ENV.key } : {}), ...extra };
  if (body !== undefined && !isBin) headers['Content-Type'] = 'application/json';
  const res = await fetch(ENV.url + p, { method, headers, body: body === undefined ? undefined : isBin ? body : JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  const text = await res.text();
  if (!res.ok) throw new Error(method + ' ' + p.split('?')[0] + ' : ' + res.status + ' ' + text.slice(0, 300));
  return text ? JSON.parse(text) : null;
}
const q = encodeURIComponent;
const enc = (p) => p.split('/').map(q).join('/');
const nowIso = () => new Date().toISOString();

async function profileOf(username) {
  const rows = await api('GET', '/rest/v1/profiles?select=id,username,features&username=eq.' + q(String(username || '').toLowerCase()));
  return rows[0] || null;
}
async function profileById(uid) {
  const rows = await api('GET', '/rest/v1/profiles?select=id,username,features&id=eq.' + uid);
  return rows[0] || null;
}
async function getDoc(uid, p) {
  const rows = await api('GET', '/rest/v1/docs?select=content,version&user_id=eq.' + uid + '&path=eq.' + q(p));
  return rows.length ? rows[0] : null;
}
// Écriture avec contrôle de version (comme le site) : false si le document a changé entre-temps.
async function putDoc(uid, p, content, version) {
  const now = nowIso();
  const rows = version == null
    ? await api('POST', '/rest/v1/docs?on_conflict=user_id,path', { user_id: uid, path: p, content, updated_at: now }, { Prefer: 'resolution=ignore-duplicates,return=representation' })
    : await api('PATCH', '/rest/v1/docs?user_id=eq.' + uid + '&path=eq.' + q(p) + '&version=eq.' + version,
      { content, version: version + 1, updated_at: now }, { Prefer: 'return=representation' });
  return rows.length > 0;
}
const parse = (doc, fallback) => { try { return doc ? JSON.parse(doc.content) : fallback; } catch (e) { return fallback; } };

// Champs qui changent à chaque passage sans que le contenu change : ignorés pour décider d'écrire.
const VOLATILE = new Set(['updated', 'errorAt', 'diag', 'tries']);
const significant = (obj) => JSON.stringify(obj, (k, v) => (VOLATILE.has(k) ? undefined : v));

let written = []; // documents écrits pendant le passage du compte en cours
// Document écrit seulement par ce script (emploi du temps, notes) : remplacé s'il a vraiment changé.
async function saveOwned(uid, p, build) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await getDoc(uid, p);
    const old = parse(doc, null);
    const next = build(old);
    if (next == null || (old && significant(old) === significant(next))) return false;
    if (dry) {
      log('[essai] écrirait', p);
      // FC_DRY_DUMP=<dossier> : ancienne et nouvelle version écrites à côté, pour les comparer.
      if (process.env.FC_DRY_DUMP) for (const [ext, v] of [['old', old], ['new', next]]) fs.writeFileSync(path.join(process.env.FC_DRY_DUMP, uid.slice(0, 8) + '_' + p.replace(/\//g, '_') + '.' + ext), JSON.stringify(v, null, 1));
      return true;
    }
    if (await putDoc(uid, p, JSON.stringify(next, null, 1) + '\n', doc ? doc.version : null)) { written.push(p); return true; }
  }
  throw new Error('Écriture de ' + p + ' impossible (modifié en même temps trois fois).');
}
// Document aussi modifié dans l'appli (calendrier, classeur) : on relit et on réapplique en cas de conflit.
// mutate(obj) modifie l'objet et renvoie true s'il a changé.
async function mutateDoc(uid, p, fallback, mutate, format = (o) => JSON.stringify(o)) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const doc = await getDoc(uid, p);
    const obj = parse(doc, structuredClone(fallback));
    if (!mutate(obj)) return false;
    if (dry) { log('[essai] écrirait', p); return true; }
    if (await putDoc(uid, p, format(obj), doc ? doc.version : null)) { written.push(p); return true; }
  }
  throw new Error('Écriture de ' + p + ' impossible (modifié en même temps dans l\'appli).');
}

// ---------- Stockage (bucket files du compte) ----------
async function storedFiles(uid, prefix) {
  const out = new Map();
  for (let offset = 0; ; offset += 1000) {
    const rows = await api('POST', '/storage/v1/object/list/files', { prefix: uid + '/' + prefix, limit: 1000, offset });
    rows.forEach((r) => { if (r.id) out.set(prefix + r.name, (r.metadata && r.metadata.size) || null); });
    if (rows.length < 1000) return out;
  }
}
async function upload(uid, rel, buf, mime) {
  if (dry) { log('[essai] enverrait un fichier'); return; }
  await api('POST', '/storage/v1/object/files/' + uid + '/' + enc(rel), buf, { 'Content-Type': mime || 'application/octet-stream' });
}
async function download(uid, rel) {
  const res = await fetch(ENV.url + '/storage/v1/object/authenticated/files/' + uid + '/' + enc(rel), { headers: { apikey: ENV.key }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error('lecture d\'un fichier : ' + res.status);
  return Buffer.from(await res.arrayBuffer());
}

// ---------- Notifications (server/notify.mjs push) ----------
// kind : libellé neutre pour le journal (le titre contient la note : il n'y est jamais écrit).
function sendNotification(uid, kind, payload) {
  if (dry) { log('[essai] notification ' + kind + ' :', payload.title, '·', payload.body); return Promise.resolve(); }
  fs.mkdirSync(path.dirname(NOTIFY_LOCK), { recursive: true });
  return new Promise((resolve) => {
    execFile('flock', ['-w', '120', NOTIFY_LOCK, process.execPath, path.join(HERE, 'notify.mjs'), 'push', uid, JSON.stringify(payload)],
      { timeout: 150000, env: { HOME: os.homedir(), PATH: process.env.PATH, LANG: process.env.LANG || 'fr_FR.UTF-8', TZ: 'Europe/Paris' } },
      (err, stdout) => {
        const out = String(stdout || '');
        const sent = (out.match(/→ 20\d/g) || []).length;
        log(ref(uid) + ' notification ' + kind + ' :', err ? 'échec' : /Aucun appareil/.test(out) ? 'aucun appareil abonné' : sent + ' appareil(s)');
        resolve();
      });
  });
}
// Types de notifications choisis dans Réglages › Notifications (notes et devoirs activés par défaut).
async function notifPrefs(uid) {
  const cfg = parse(await getDoc(uid, 'notifications/config.json'), null);
  const s = (cfg && cfg.settings) || {};
  return { notes: !(s.notes && s.notes.on === false), devoirs: !(s.devoirs && s.devoirs.on === false) };
}

// ---------- Outils repris de tools/edt.mjs ----------
const day = 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
const RULES = [[/SPORT|\bEPS\b/, null], [/MATH/, 'maths'], [/CHIM/, 'chimie'], [/PHYS/, 'physique'], [/INDUS|INGENIEUR|^S\.?I\.?$/, 'si'], [/ANGL/, 'anglais'], [/FRANC|PHILO/, 'francais']];
let deckIndex = { matieres: [] };
function matiereOf(label) {
  const t = plain(label);
  const own = deckIndex.matieres.find((m) => plain(m.nom) === t || plain(m.id) === t);
  if (own) return own.id;
  const r = RULES.find(([re, id]) => re.test(t) && (id === null || deckIndex.matieres.some((m) => m.id === id)));
  return r ? r[1] : '';
}
// Nom affiché d'une matière dans les notifications : celui des paquets, sinon celui de l'ENT.
function subjectName(label) {
  const mat = matiereOf(label);
  const m = mat && deckIndex.matieres.find((x) => x.id === mat);
  if (m) return m.nom;
  const s = String(label || '').trim().toLowerCase();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'une matière';
}
function htmlToText(html) {
  return String(html || '')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi, (m, href, txt) => txt.replace(/<[^>]+>/g, '') + ' (' + href + ')')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d)>/gi, '\n').replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function parisParts(isoStr) {
  const d = new Date(isoStr);
  const f = (loc, o) => new Intl.DateTimeFormat(loc, { timeZone: 'Europe/Paris', ...o }).format(d);
  return { date: f('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }), time: f('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) };
}
function parisToIso(date, hm) {
  for (const off of ['+01:00', '+02:00']) {
    const v = new Date(date + 'T' + hm + ':00' + off).toISOString();
    const p = parisParts(v);
    if (p.date === date && p.time === hm) return v;
  }
  return new Date(date + 'T' + hm + ':00+01:00').toISOString();
}
const todayParis = () => parisParts(new Date().toISOString()).date;
// Le week-end (du samedi au lundi 7 h), l'ENT est en « sourdine » : un échec y est normal (comme sur le site).
function inSourdine(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const wd = p.find((x) => x.type === 'weekday').value, h = Number(p.find((x) => x.type === 'hour').value);
  return wd === 'Sat' || wd === 'Sun' || (wd === 'Mon' && h < 7);
}
const fmtMark = (n) => String(Math.round(n * 100) / 100).replace('.', ',');
const entId = (id) => 'ent-' + String(id).replace(/[^a-zA-Z0-9]/g, '-');

// ---------- Colloscope ----------
const COLLE_NOM = { maths: 'maths', physique: 'physique', chimie: 'chimie', si: 'SI', anglais: 'anglais', francais: 'français' };
const colleTitle = (mat) => 'Colle ' + (/^[aeiouyé]/i.test(COLLE_NOM[mat] || mat) ? 'd\'' : 'de ') + (COLLE_NOM[mat] || mat);
const colleLesson = (k) => ({ id: k.id, start: parisToIso(k.date, k.start), end: parisToIso(k.date, k.end), title: colleTitle(k.mat), mat: k.mat,
  colle: true, room: k.room || null, teachers: k.teacher ? [k.teacher] : [], canceled: false });
const colleItem = (k, now = Date.now()) => ({
  id: k.id, title: [k.teacher, k.room].filter(Boolean).join(' · '), type: 'colle', mat: k.mat, chaps: [], date: k.date, time: k.start, prio: 0, flag: false,
  notes: 'De ' + k.start.replace(':', 'h') + ' à ' + k.end.replace(':', 'h') + (k.room ? ', salle ' + k.room : '') + '.',
  subs: [], done: false, created: now, t: now, doneAt: null, src: 'colloscope',
});
// Vraies colles du groupe à la place des créneaux « COLLES TSI » (anciennes colles comprises : pas de doublon).
function applyColles(lessons, colles) {
  if (!colles || !Array.isArray(colles.colles)) return;
  const hide = plain(colles.hideTitle || 'COLLES TSI');
  for (let i = lessons.length - 1; i >= 0; i--) if (lessons[i].colle || plain(lessons[i].title) === hide) lessons.splice(i, 1);
  for (const k of colles.colles) lessons.push(colleLesson(k));
}
// Colles d'un compte : son edt/colles.json s'il en a un, sinon celles de son groupe (choisi dans
// Réglages › Mon ENT, ou indiqué dans skolengo-share.json).
const shareCfg = () => readJson(SHARE_FILE) || {};
const shareList = () => (shareCfg().recipients || []).map((r) => (typeof r === 'string' ? { user: r, group: null } : r));
async function collesFor(uid) {
  const own = parse(await getDoc(uid, 'edt/colles.json'), null);
  if (own && Array.isArray(own.colles)) return own;
  let group = (parse(await getDoc(uid, 'edt/groupe.json'), {}) || {}).group;
  if (group == null) {
    const prof = await profileById(uid);
    const r = prof && shareList().find((x) => String(x.user).toLowerCase() === prof.username);
    group = r && r.group;
  }
  if (group == null || group === '') return null;
  const groups = readJson(GROUPS_FILE) || {};
  return { group: String(group), hideTitle: 'COLLES TSI', colles: groups[String(group)] || [] };
}

// ---------- Calendrier : devoirs de l'ENT et colles (on n'ajoute que ce qui manque) ----------
function agendaMutation(homework, colles) {
  return (agenda) => {
    agenda.items = agenda.items || [];
    agenda.deleted = agenda.deleted || [];
    const gone = new Set(agenda.deleted);
    const have = new Set(agenda.items.map((it) => it.id));
    const today = todayParis();
    let addedHw = 0, addedColles = 0, changed = false;
    for (const h of homework || []) {
      const id = entId(h.id);
      if (have.has(id) || gone.has(id) || h.done) continue; // déjà là, supprimé ou fait : on ne touche à rien
      const { date, time } = parisParts(h.due);
      if (date < today) continue;
      const mat = matiereOf(h.subject);
      const now = Date.now();
      agenda.items.push({
        id, title: (mat ? '' : (h.subject ? h.subject + ' : ' : '')) + (h.title || 'Devoir'), type: 'devoir', mat, chaps: [],
        date, time: time && time !== '00:00' ? time : null, prio: 0, flag: false,
        notes: htmlToText(h.html), subs: [], done: false, created: now, t: now, doneAt: null, src: 'ent',
        ...((h.attachments || []).length ? { attachments: h.attachments } : {}),
      });
      have.add(id);
      addedHw++;
    }
    for (const k of (colles && Array.isArray(colles.colles) ? colles.colles : [])) {
      if (have.has(k.id) || gone.has(k.id) || k.date < today) continue;
      agenda.items.push(colleItem(k));
      have.add(k.id);
      addedColles++;
    }
    // Les devoirs déjà dans le calendrier reçoivent la liste de leurs pièces jointes.
    for (const h of homework || []) {
      const it = agenda.items.find((x) => x.id === entId(h.id));
      if (it && (h.attachments || []).length && JSON.stringify(it.attachments || []) !== JSON.stringify(h.attachments)) { it.attachments = h.attachments; it.t = Date.now(); changed = true; }
    }
    if (addedHw || addedColles) log('Calendrier : devoirs ajoutés', addedHw, '· colles ajoutées', addedColles);
    return addedHw > 0 || addedColles > 0 || changed;
  };
}

// ---------- Pièces jointes des devoirs : PDF rangés au Classeur, autres fichiers à part ----------
const blobSha = (buf) => crypto.createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + buf.length + '\0'), buf])).digest('hex');
async function fetchAttachments(uid, user, student, homework, diag) {
  const today = todayParis();
  const stored = new Map([...(await storedFiles(uid, 'classeur/files/')), ...(await storedFiles(uid, 'edt/files/'))]);
  const newDocs = [];
  let added = 0;
  for (const h of homework) {
    if (parisParts(h.due).date < today) continue;
    let full = null;
    try { full = await user.getHomeworkAssignment(student, h.id); } catch (e) {
      diag.push('devoir ' + h.id + ' : ' + e.message);
      try { full = await user.getHomeworkAssignment(student, h.id, undefined, ['attachments']); } catch (e2) { diag.push('devoir ' + h.id + ' (PJ seules) : ' + e2.message); }
    }
    if (full) diag.push('devoir ' + h.id + ' : ' + ((full.attachments || []).length) + ' PJ' + (full.pedagogicContent ? ', contenu pédagogique' : ''));
    const atts = (full && full.attachments) || [];
    h.attachments = [];
    for (const a of atts) {
      diag.push('PJ trouvée : ' + (a.name || a.id) + ' · ' + (a.mimeType || '?') + ' · ' + (a.url ? String(a.url).replace(/[?#].*$/, '').slice(0, 80) : 'sans adresse'));
      const safe = String(a.id).replace(/[^a-zA-Z0-9]/g, '-');
      const name = a.name || ('piece-jointe-' + safe);
      const isPdf = /pdf/i.test(a.mimeType || '') || /\.pdf$/i.test(name);
      const file = isPdf ? 'classeur/files/ent-' + safe + '.pdf' : 'edt/files/' + safe + '-' + name.replace(/[^a-zA-Z0-9._-]/g, '_');
      let buf = null;
      if (!stored.has(file)) {
        try {
          const stream = await user.downloadAttachment(a);
          const chunks = [];
          for await (const c of stream) chunks.push(Buffer.from(c));
          buf = Buffer.concat(chunks);
          await upload(uid, file, buf, isPdf ? 'application/pdf' : (a.mimeType || 'application/octet-stream'));
          stored.set(file, buf.length);
          added++;
        } catch (e) {
          // Fichier servi par le site de l'ENT (session du navigateur) : on garde le lien.
          diag.push('PJ ' + name + ' : lien seulement (' + ((e.response && e.response.status) || '') + ' ' + e.message + ')');
          h.attachments.push({ name, url: a.url, mime: a.mimeType || null });
          continue;
        }
      }
      const att = { name, file, mime: a.mimeType || null, size: stored.get(file) || (buf && buf.length) || null };
      if (isPdf) {
        const docId = 'ent-' + safe;
        newDocs.push({ docId, name, file, buf, size: att.size, subject: h.subject });
        att.doc = docId;
      }
      h.attachments.push(att);
    }
  }
  // Classeur : les PDF qui n'y sont pas encore.
  if (newDocs.length) {
    const index = parse(await getDoc(uid, 'classeur/index.json'), { version: 1, docs: [] });
    const known = new Set((index.docs || []).map((d) => d.id));
    for (const d of newDocs) if (!known.has(d.docId) && !d.buf && !dry) d.buf = await download(uid, d.file); // déjà stocké, pas encore rangé
    await mutateDoc(uid, 'classeur/index.json', { version: 1, docs: [] }, (idx) => {
      idx.docs = idx.docs || [];
      let changed = false;
      for (const d of newDocs) {
        if (idx.docs.some((x) => x.id === d.docId)) continue;
        idx.docs.push({ id: d.docId, nom: d.name.replace(/\.pdf$/i, ''), type: 'td', chapId: '', matiere: matiereOf(d.subject), file: d.file,
          sha: d.buf ? blobSha(d.buf) : '', size: d.size, added: Date.now(), src: 'ent' });
        changed = true;
      }
      return changed;
    }, (o) => JSON.stringify(o, null, 2) + '\n');
  }
  log('Pièces jointes téléchargées :', added);
}

// ---------- Notes (module Évaluations de Skolengo) ----------
// Renvoie { periods } ou { error, tries } quand le serveur de Skolengo plante sur ce module.
async function fetchNotes(user, student) {
  const tries = [];
  const attempt = async (label, fn) => { try { return await fn(); } catch (e) { tries.push(label + ' : ' + [e && (e.status || (e.response && e.response.status)), e && e.code, e && e.title, (e && e.message) || e].filter(Boolean).join(' | ')); return null; } };
  let settings = await attempt('réglages', () => user.getEvaluationSettings(student));
  if (!settings) settings = await attempt('réglages (périodes)', () => user.getEvaluationSettings(student, 20, 0, {}, ['periods']));
  const s0 = settings && settings[0];
  const today = todayParis();
  const periods = [];
  for (const per of (s0 && s0.periods) || []) {
    // L'appli officielle demande seulement certains champs : le serveur évite alors de construire
    // les fiches complètes des personnes, là où il plante.
    const FIELDS = { fields: {
      evaluationService: 'coefficient,average,studentAverage,scale,subject,evaluations,teachers',
      subject: 'label,color',
      evaluation: 'title,topic,dateTime,coefficient,average,min,max,scale,evaluationResult',
      evaluationResult: 'mark,nonEvaluationReason,comment',
      teacher: 'firstName,lastName,title',
    } };
    const BASE = ['subject', 'evaluations', 'evaluations.evaluationResult'];
    let ev = await attempt('notes ' + per.label + ' (champs choisis)', () => user.getEvaluation(student, per.id, 100, 0, FIELDS, [...BASE, 'teachers']));
    if (!ev) ev = await attempt('notes ' + per.label + ' (champs choisis, sans profs)', () => user.getEvaluation(student, per.id, 100, 0, FIELDS, BASE));
    if (!ev) ev = await attempt('notes ' + per.label + ' (sans profs)', () => user.getEvaluation(student, per.id, 100, 0, {}, BASE));
    if (!ev) ev = await attempt('notes ' + per.label + ' (sans inclusions)', () => user.getEvaluation(student, per.id, 100, 0, { fields: { evaluationService: 'coefficient,average,studentAverage,scale' } }, []));
    if (!ev) ev = await attempt('notes ' + per.label, () => user.getEvaluation(student, per.id, 100));
    if (!ev) continue;
    const subjects = ev.map((e) => ({
      label: (e.subject && e.subject.label) || '', mat: matiereOf(e.subject && e.subject.label),
      // Ordre fixe (l'ENT renvoie professeurs et évaluations d'une même date dans un ordre variable).
      teacher: (e.teachers || []).map((t) => [t.title, t.lastName].filter(Boolean).join(' ')).filter(Boolean).sort().join(', '),
      coef: e.coefficient ?? 1, average: e.studentAverage ?? null, classAverage: e.average ?? null, min: e.min ?? null, max: e.max ?? null,
      evaluations: (e.evaluations || []).slice().sort((a, b) => String(b.dateTime || '').localeCompare(String(a.dateTime || '')) || String(a.id).localeCompare(String(b.id), 'en', { numeric: true })).map((x) => {
        const r = x.evaluationResult || {};
        const mark = typeof r.mark === 'number' ? r.mark : null;
        return {
          id: x.id, mark, raw: mark === null ? (r.nonEvaluationReason || 'Non évalué') : String(mark), scale: x.scale ?? 20,
          title: x.title || null, topic: x.topic || null, date: x.dateTime || null, coef: x.coefficient ?? null,
          classAverage: x.average ?? null, min: x.min ?? null, max: x.max ?? null, comment: r.comment || null,
        };
      }),
    })).filter((x, i, all) => x.evaluations.length || all.findIndex((y) => y.label === x.label) === i); // matières en double (EPS)
    // Intitulés : absents de la liste, on les lit dans le détail de chaque évaluation (mêmes champs réduits).
    for (const sub of subjects) for (const x of sub.evaluations) {
      if (x.topic || !x.id) continue;
      const d = await attempt('détail ' + x.id, () => user.getEvaluationDetail(student, x.id, { fields: {
        evaluation: 'title,topic,dateTime,coefficient,min,max,average,scale,evaluationResult', evaluationResult: 'mark,nonEvaluationReason,comment',
      } }, ['evaluationResult']));
      if (!d) continue;
      x.title = d.title || x.title; x.topic = d.topic || null;
      if (x.classAverage === null) x.classAverage = d.average ?? null;
      if (x.min === null) x.min = d.min ?? null;
      if (x.max === null) x.max = d.max ?? null;
      if (x.coef === null) x.coef = d.coefficient ?? null;
      if (!x.comment && d.evaluationResult) x.comment = d.evaluationResult.comment || null;
    }
    // Une note ne compte pas dans la moyenne quand son coefficient est nul (grisée sur l'ENT).
    for (const sub of subjects) for (const x of sub.evaluations) x.counted = x.coef !== 0;
    // Moyenne générale : moyenne des matières pondérée par leurs coefficients.
    const avg = (k) => { const v = subjects.filter((x) => typeof x[k] === 'number'); const w = v.reduce((a, x) => a + (x.coef || 1), 0); return w ? Math.round(v.reduce((a, x) => a + x[k] * (x.coef || 1), 0) / w * 100) / 100 : null; };
    periods.push({ id: per.id, label: per.label, current: (per.startDate || '') <= today && today <= (per.endDate || '9999'), general: avg('average'), classGeneral: avg('classAverage'), subjects });
  }
  if (!periods.some((p) => p.subjects.length)) return { error: true, tries };
  return { periods };
}

// ---------- Partage de l'emploi du temps avec les camarades (sans ENT connecté) ----------
async function share(edt, agenda, colles) {
  const list = shareList();
  if (!list.length) return 0;
  const groups = readJson(GROUPS_FILE) || {};
  const ownGroup = colles && colles.group != null ? String(colles.group) : null;
  const today = todayParis();
  const ent = (agenda.items || []).filter((it) => it.src === 'ent' && !it.done && (it.date || '') >= today);
  const ownColles = (agenda.items || []).filter((it) => it.src === 'colloscope' && !it.done && (it.date || '') >= today);
  const profs = [];
  for (const r of list) { const p = await profileOf(r.user); if (p) profs.push({ r, p }); else log('Partage : un compte de skolengo-share.json est introuvable.'); }
  // Les camarades qui ont connecté leur propre ENT reçoivent le leur.
  const linked = profs.length ? new Set((await api('GET', '/rest/v1/ent_accounts?select=user_id&user_id=in.(' + profs.map((x) => x.p.id).join(',') + ')')).map((x) => x.user_id)) : new Set();
  let changedAccounts = 0;
  for (const { r, p: prof } of profs) {
    const uid = prof.id;
    if (linked.has(uid)) continue;
    const group = r.group != null ? String(r.group) : ownGroup;
    // Même groupe : mon emploi du temps tel quel ; autre groupe : ses propres colles à la place des miennes.
    let e = edt, shared = [...ownColles, ...ent];
    if (group !== ownGroup) {
      const gc = groups[group] || [];
      if (!gc.length) log('Partage ' + ref(uid) + ' : aucune colle connue pour son groupe');
      e = { ...edt, lessons: [...(edt.lessons || []).filter((l) => !l.colle), ...gc.map(colleLesson)].sort((a, b) => a.start.localeCompare(b.start)) };
      shared = [...gc.filter((k) => k.date >= today).map((k) => colleItem(k)), ...ent];
    }
    let changed = await saveOwned(uid, 'edt/edt.json', () => e);
    if (!(prof.features && prof.features.edt)) {
      if (!dry) await api('PATCH', '/rest/v1/profiles?id=eq.' + uid, { features: { ...(prof.features || {}), edt: true } }, { Prefer: 'return=minimal' });
      changed = true;
    }
    // Calendrier : on ajoute seulement ce qui manque (un élément supprimé par le compte ne revient pas).
    let added = 0;
    await mutateDoc(uid, 'agenda.json', { version: 1, items: [], deleted: [] }, (ag) => {
      ag.items = ag.items || []; ag.deleted = ag.deleted || [];
      const have = new Set([...ag.items.map((x) => x.id), ...ag.deleted]);
      const add = shared.filter((it) => !have.has(it.id)).map((it) => ({ ...it, t: Date.now() }));
      added = add.length;
      ag.items.push(...add);
      return add.length > 0;
    });
    if (changed || added) changedAccounts++;
    log('Partage ' + ref(uid) + ' : emploi du temps ' + (changed ? 'mis à jour' : 'inchangé') + ', ' + added + ' élément(s) ajouté(s) au calendrier.');
  }
  return changedAccounts;
}

// ---------- Notifications : ce qui est nouveau depuis le dernier passage ----------
function newGrades(state, periods) {
  const out = [];
  for (const p of periods) for (const s of p.subjects) for (const x of s.evaluations) {
    if (!x.id) continue;
    const before = state.grades[x.id];
    const now = typeof x.mark === 'number' ? x.mark : null;
    if (now !== null && (before === undefined || before === null)) out.push({ s, x });
    state.grades[x.id] = now;
  }
  return out;
}
function newHomework(state, homework) {
  const known = new Set(state.homework);
  const today = todayParis();
  const out = homework.filter((h) => !known.has(String(h.id)) && !h.done && parisParts(h.due).date >= today);
  state.homework = [...new Set([...state.homework, ...homework.map((h) => String(h.id))])].slice(-500);
  return out;
}
function dueText(due) {
  return new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(due));
}

// ---------- Jetons d'un compte ----------
// Le jeton de renouvellement change à chaque fois : il est écrit d'abord dans spool/ (sur le disque, chiffré),
// puis dans Supabase. Si Supabase ne répond pas, le passage suivant reprend celui du spool.
const spoolFile = (uid) => path.join(SPOOL, uid + '.json');
function completeTokenSet(t, old) {
  t = JSON.parse(JSON.stringify(t));
  for (const k of ['refresh_token', 'id_token', 'scope']) if (!t[k] && old && old[k]) t[k] = old[k];
  if (!t.token_type) t.token_type = 'Bearer';
  if (!(t.expires_at > Date.now() / 1000)) {
    let exp = 0;
    try { exp = JSON.parse(Buffer.from(String(t.access_token).split('.')[1], 'base64url').toString()).exp || 0; } catch (e) { /* jeton opaque */ }
    t.expires_at = exp > Date.now() / 1000 ? exp : Math.floor(Date.now() / 1000) + 3600;
  }
  return t;
}
async function storeToken(acc, t) {
  const sealed = seal(acc.uid, 'token', t);
  writePrivate(spoolFile(acc.uid), { gen: acc.gen, token_enc: sealed, at: Date.now() });
  const rows = await api('PATCH', '/rest/v1/ent_accounts?user_id=eq.' + acc.uid + '&token_gen=eq.' + acc.gen,
    { token_enc: sealed, refreshed_at: nowIso() }, { Prefer: 'return=representation' });
  if (!rows.length) { acc.replaced = true; log(ref(acc.uid) + ' connexion remplacée ou supprimée pendant le passage : jeton renouvelé abandonné.'); }
  fs.rmSync(spoolFile(acc.uid), { force: true });
}
// Jeton du spool laissé par un passage précédent (même connexion) : il est plus récent que celui de Supabase.
async function recoverSpool(uid, row) {
  const s = readJson(spoolFile(uid));
  if (!s) return row.token_enc;
  if (s.gen !== row.token_gen) { fs.rmSync(spoolFile(uid), { force: true }); return row.token_enc; }
  log(ref(uid) + ' jeton renouvelé repris du disque.');
  await api('PATCH', '/rest/v1/ent_accounts?user_id=eq.' + uid + '&token_gen=eq.' + row.token_gen, { token_enc: s.token_enc, refreshed_at: new Date(s.at).toISOString() }, { Prefer: 'return=minimal' });
  fs.rmSync(spoolFile(uid), { force: true });
  return s.token_enc;
}
function readSchool() {
  checkPrivate(SCHOOL_FILE);
  const s = readJson(SCHOOL_FILE);
  if (!s || !s.id || !s.emsOIDCWellKnownUrl) die('Lycée inconnu (' + SCHOOL_FILE + ') : lance d\'abord « migrate ».');
  return s;
}
async function oidClient(school) {
  const { Skolengo } = require('scolengo-api');
  let err = null;
  for (let i = 0; i < 3; i++) {
    try { return await Skolengo.getOIDClient(school); } catch (e) { err = e; await sleep(4000); }
  }
  throw new Error('adresse de connexion de MBN injoignable (' + ((err && err.message) || err) + ')');
}
async function revokeTokens(school, t) {
  try {
    const oid = await oidClient(school);
    if (t.refresh_token) await oid.revoke(t.refresh_token, 'refresh_token');
    if (t.access_token) await oid.revoke(t.access_token, 'access_token').catch(() => {});
    return true;
  } catch (e) { log('Révocation chez MBN impossible :', String(e.message || e).slice(0, 120)); return false; }
}

// ---------- Synchronisation d'un compte ----------
async function sync(acc, state) {
  const { uid } = acc;
  const { Skolengo } = require('scolengo-api');
  deckIndex = parse(await getDoc(uid, 'decks/index.json'), { matieres: [] });
  const colles = await collesFor(uid);
  const now = new Date();
  const monday = new Date(now.getTime() - ((now.getDay() + 6) % 7) * day);
  const start = iso(new Date(monday.getTime() - 7 * day));          // semaine précédente
  const end = iso(new Date(monday.getTime() + (8 * 7 - 1) * day)); // et huit semaines à venir
  const summary = {};

  let user, student, agendas, oidErr = '';
  try {
    let oid = null;
    try { oid = await oidClient(acc.school); } catch (e) { oidErr = e.message; log('Client OpenID Connect indisponible :', oidErr); }
    user = new Skolengo(oid, acc.school, acc.tokenSet, {
      onTokenRefresh: (tokenSet) => {
        const t = completeTokenSet(tokenSet, acc.tokenSet);
        acc.tokenSet = t;
        if (user) user.tokenSet = t; // un second renouvellement (réponse 401) repart du jeton complet
        acc.saving = acc.saving.then(() => storeToken(acc, t)).catch((e) => { acc.saveError = e; log(ref(uid) + ' jeton renouvelé : enregistrement dans Supabase impossible (gardé sur le disque) :', e.message); });
        log(ref(uid) + ' jeton ENT renouvelé.');
      },
    });
    // Renouvelle le jeton s'il expire bientôt (le jeton de renouvellement reste ainsi valide).
    const exp = acc.tokenSet.expires_at || 0;
    if (args.includes('--force-refresh') || exp * 1000 < Date.now() + 10 * 60000) await user.refreshToken();
    await acc.saving;
    if (acc.replaced) return { ok: false, replaced: true, msg: 'Connexion remplacée.', summary };
    student = user.getTokenClaims().sub;
    agendas = await user.getAgenda(student, start, end, 100);
  } catch (e) {
    const status = e && e.response && e.response.status;
    // Jeton refusé par MBN (invalid_grant) : il faut se reconnecter. Un refus 401 de l'API peut être passager :
    // il ne compte comme jeton expiré qu'au troisième passage de suite (voir syncOne).
    const auth = e && (e.error === 'invalid_grant' || /invalid_grant/i.test(String(e.message)));
    const msg = auth
      ? 'Connexion à Mon Bureau Numérique expirée : reconnecte-la dans Réglages › Mon ENT.'
      : 'Échec de la récupération (' + (status ? 'HTTP ' + status : String((e && e.message) || e).slice(0, 150)) + ').' + (oidErr ? ' Détail : ' + oidErr.slice(0, 150) : '');
    log(ref(uid) + ' erreur :', auth ? 'jeton expiré ou révoqué' : msg);
    // Même sans Skolengo, le colloscope s'applique aux cours déjà connus ; les dernières données restent.
    await saveOwned(uid, 'edt/edt.json', (prev) => {
      const p = prev || { lessons: [], homework: [] };
      const lessons = [...(p.lessons || [])];
      applyColles(lessons, colles);
      lessons.sort((x, y) => x.start.localeCompare(y.start));
      return { ...p, lessons, error: msg, errorAt: p.error === msg && p.errorAt ? p.errorAt : Date.now() };
    });
    await saveOwned(uid, 'edt/notes.json', (prev) => (prev && prev.periods
      ? { ...prev, error: auth ? msg : 'Mise à jour impossible : la connexion à Mon Bureau Numérique échoue.', errorAt: prev.errorAt || Date.now() } : null));
    const agenda = await agendaAfter(uid, [], colles);
    return { ok: false, auth, unauthorized: status === 401, msg, summary, edt: parse(await getDoc(uid, 'edt/edt.json'), { lessons: [], homework: [] }), agenda, colles };
  }

  const name = (t) => [t.title, t.lastName].filter(Boolean).join(' ') || [t.firstName, t.lastName].filter(Boolean).join(' ');
  const lessons = [], homework = [];
  for (const a of agendas) {
    for (const l of a.lessons || []) {
      lessons.push({
        id: l.id, start: l.startDateTime, end: l.endDateTime,
        title: (l.subject && l.subject.label) || l.title || '',
        color: (l.subject && l.subject.color) || null,
        room: [l.location, l.locationComplement].filter(Boolean).join(' · ') || null,
        teachers: (l.teachers || []).map(name).filter(Boolean),
        canceled: !!l.canceled,
      });
    }
    for (const h of a.homeworkAssignments || []) {
      homework.push({ id: h.id, title: h.title || '', due: h.dueDateTime || a.date, subject: (h.subject && h.subject.label) || '', done: !!h.done, html: h.html || '' });
    }
  }
  applyColles(lessons, colles);
  lessons.sort((x, y) => x.start.localeCompare(y.start));
  log(ref(uid) + ' cours :', lessons.length, '| devoirs :', homework.length);
  summary.cours = lessons.length;
  summary.devoirs = homework.length;

  const diag = [];
  await fetchAttachments(uid, user, student, homework, diag);
  const edt = { updated: Date.now(), from: start, to: end, lessons, homework, diag };
  await saveOwned(uid, 'edt/edt.json', () => edt);
  const agenda = await agendaAfter(uid, homework, colles);

  const notes = await fetchNotes(user, student);
  let grades = [];
  if (notes.error) {
    log(ref(uid) + ' notes : échec (' + notes.tries.length + ' essais)');
    await saveOwned(uid, 'edt/notes.json', (prev) => ({ ...(prev || {}), periods: (prev && prev.periods) || [], source: 'api',
      error: 'L\'API de Skolengo ne donne pas encore les notes (panne de leur serveur). Nouvel essai automatique toutes les 4 heures.',
      errorAt: (prev && prev.errorAt) || Date.now(), tries: notes.tries }));
  } else {
    log(ref(uid) + ' notes :', notes.periods.length, 'période(s)');
    await saveOwned(uid, 'edt/notes.json', () => ({ source: 'api', updated: Date.now(), periods: notes.periods }));
    const today = todayParis();
    await saveOwned(uid, 'edt/notes-history.json', (prev) => {
      const hist = { points: [...((prev && prev.points) || [])] };
      notes.periods.forEach((p) => {
        if (p.general === null) return;
        hist.points = hist.points.filter((x) => !(x.date === today && x.period === p.label));
        hist.points.push({ date: today, period: p.label, general: p.general, classGeneral: p.classGeneral });
      });
      return hist;
    });
    // Premier relevé réussi : les notes actuelles servent de point de départ (pas de notification).
    const gradesFirst = !state.gradesInit;
    grades = newGrades(state, notes.periods);
    if (gradesFirst) { log(ref(uid) + ' premier relevé des notes : aucune notification.'); grades = []; }
    state.gradesInit = true;
    summary.notes = notes.periods.reduce((a, p) => a + p.subjects.reduce((b, s) => b + s.evaluations.length, 0), 0);
  }
  const hwFirst = !state.homeworkInit;
  let hw = newHomework(state, homework);
  if (hwFirst) { log(ref(uid) + ' premier relevé des devoirs : aucune notification.'); hw = []; }
  state.homeworkInit = true;

  const prefs = await notifPrefs(uid);
  if (prefs.notes) for (const { s, x } of grades) {
    await sendNotification(uid, 'nouvelle note', {
      title: 'Nouvelle note en ' + subjectName(s.label) + ' : ' + fmtMark(x.mark) + '/' + (x.scale ?? 20),
      body: [x.topic || x.title, x.classAverage != null ? 'moyenne de la classe ' + fmtMark(x.classAverage) : ''].filter(Boolean).join(' · ') || 'Touche pour voir tes notes.',
      tag: 'note-' + String(x.id).slice(0, 40), url: './#notes',
    });
  }
  if (prefs.devoirs) for (const h of hw) {
    await sendNotification(uid, 'nouveau devoir', {
      title: 'Nouveau devoir en ' + subjectName(h.subject),
      body: (h.title || 'Devoir') + ' · pour ' + dueText(h.due),
      tag: 'devoir-' + String(h.id).slice(0, 40), url: './#calendrier',
    });
  }
  summary.nouvelles_notes = grades.length;
  summary.nouveaux_devoirs = hw.length;
  return { ok: true, summary, edt, agenda, colles };
}
async function agendaAfter(uid, homework, colles) {
  await mutateDoc(uid, 'agenda.json', { version: 1, items: [], deleted: [] }, agendaMutation(homework, colles));
  return parse(await getDoc(uid, 'agenda.json'), { items: [] });
}

// ---------- Suivi des passages (table sync_runs, lue par le site) ----------
async function cleanStaleRuns() {
  if (dry) return;
  await api('DELETE', '/rest/v1/sync_runs?created_at=lt.' + q(new Date(Date.now() - 30 * day).toISOString()), undefined, { Prefer: 'return=minimal' });
  // Passage interrompu (arrêt du serveur) : signalé, pour que le site n'affiche pas « en cours » sans fin.
  await api('PATCH', '/rest/v1/sync_runs?statut=eq.en_cours&started_at=lt.' + q(new Date(Date.now() - 20 * 60000).toISOString()),
    { statut: 'erreur', erreur: 'Synchronisation interrompue.', finished_at: nowIso() }, { Prefer: 'return=minimal' });
}
async function startRuns(uid, source) {
  if (dry) return { ids: [] };
  const now = nowIso();
  if (source === 'auto') {
    const [row] = await api('POST', '/rest/v1/sync_runs', { user_id: uid, source: 'auto', statut: 'en_cours', started_at: now }, { Prefer: 'return=representation' });
    return { ids: [row.id] };
  }
  const claimed = await api('PATCH', '/rest/v1/sync_runs?user_id=eq.' + uid + '&statut=eq.en_attente', { statut: 'en_cours', started_at: now }, { Prefer: 'return=representation' });
  return claimed.length ? { ids: claimed.map((r) => r.id) } : null; // déjà traitée par un autre passage
}
async function finishRuns(runs, statut, erreur, resume) {
  if (dry || !runs || !runs.ids.length) return;
  await api('PATCH', '/rest/v1/sync_runs?id=in.(' + runs.ids.join(',') + ')',
    { statut, erreur: erreur ? String(erreur).slice(0, 500) : null, resume: resume || null, finished_at: nowIso() }, { Prefer: 'return=minimal' });
}
async function failPending(uid, msg) {
  if (dry) return;
  await api('PATCH', '/rest/v1/sync_runs?user_id=eq.' + uid + '&statut=eq.en_attente', { statut: 'erreur', erreur: msg, finished_at: nowIso() }, { Prefer: 'return=minimal' });
}

// Un seul passage à la fois par compte (minuteur, bouton, connexion) : « bail » enregistré dans la base.
async function lease(uid) {
  const now = new Date();
  const rows = await api('PATCH', '/rest/v1/ent_accounts?user_id=eq.' + uid + '&or=' + q('(busy_until.is.null,busy_until.lt."' + now.toISOString() + '")'),
    { busy_until: new Date(now.getTime() + LEASE_MS).toISOString() }, { Prefer: 'return=representation' });
  return rows[0] || null;
}
const release = (uid) => api('PATCH', '/rest/v1/ent_accounts?user_id=eq.' + uid, { busy_until: null }, { Prefer: 'return=minimal' }).catch(() => {});
const accountRow = async (uid) => (await api('GET', '/rest/v1/ent_accounts?select=user_id,statut,token_gen&user_id=eq.' + uid))[0] || null;

const emptyState = () => ({ grades: {}, homework: [], failure: null, gradesInit: false, homeworkInit: false });

// source : 'auto' (minuteur) ou 'manuel' (bouton « Actualiser » ou première synchronisation après connexion).
async function syncOne(uid, source, shareFrom) {
  let row = await lease(uid);
  if (!row && source === 'manuel') {
    // Passage du minuteur en cours sur ce compte : on attend qu'il finisse (au plus 5 minutes).
    for (let i = 0; i < 30 && !row; i++) {
      if (!(await accountRow(uid))) break;
      await sleep(10000);
      row = await lease(uid);
    }
  }
  if (!row) {
    if (source === 'manuel') {
      const a = await accountRow(uid);
      await failPending(uid, a ? 'Synchronisation déjà en cours, réessaie dans quelques minutes.' : 'ENT non connecté.');
    }
    return 'occupé';
  }
  try {
    if (row.statut !== 'actif') {
      if (source === 'manuel') await failPending(uid, 'Ta connexion à Mon Bureau Numérique a expiré : reconnecte-la dans Réglages › Mon ENT.');
      return 'expiré';
    }
    const runs = await startRuns(uid, source);
    if (!runs && !dry) return 'rien';
    written = [];
    log(ref(uid) + ' synchronisation (' + source + (dry ? ', essai' : '') + ')');
    let tokenSet, state;
    try {
      tokenSet = unseal(uid, 'token', await recoverSpool(uid, row));
      state = row.state_enc ? { ...emptyState(), ...unseal(uid, 'state', row.state_enc) } : emptyState();
    } catch (e) {
      log(ref(uid) + ' jeton illisible :', e.message);
      await finishRuns(runs, 'erreur', 'Jeton illisible sur le serveur : reconnecte ton ENT.', null);
      return 'erreur';
    }
    const acc = { uid, gen: row.token_gen, school: readSchool(), tokenSet, saving: Promise.resolve(), replaced: false };
    let res;
    try {
      res = await sync(acc, state);
      await acc.saving;
    } catch (e) {
      log(ref(uid) + ' ERREUR', String(e.message).slice(0, 300));
      await acc.saving;
      await finishRuns(runs, 'erreur', 'Erreur du serveur : ' + e.message, null);
      return 'erreur';
    }
    if (acc.replaced || res.replaced) { await finishRuns(runs, 'erreur', 'Connexion à l\'ENT remplacée pendant la synchronisation.', null); return 'remplacé'; }
    // Connexion à l'ENT : une seule notification par panne, puis « rétablie ».
    // Le week-end, l'ENT est en sourdine : seul un jeton expiré est signalé.
    const upd = { last_try_at: nowIso() };
    if (!res.ok) {
      const f = state.failure || { since: Date.now(), count: 0, notified: false };
      f.count++;
      f.c401 = res.unauthorized ? (f.c401 || 0) + 1 : 0;
      if (f.c401 >= 3) { res.auth = true; res.msg = 'Connexion à Mon Bureau Numérique expirée : reconnecte-la dans Réglages › Mon ENT.'; }
      if (!f.notified && (res.auth || (f.count >= 2 && !inSourdine()))) {
        await sendNotification(uid, 'connexion ENT en échec', res.auth
          ? { title: 'Reconnecte ton ENT', body: 'Ta connexion à Mon Bureau Numérique a expiré : reconnecte-la dans Réglages › Mon ENT.', tag: 'ent-erreur', url: './#parametres' }
          : { title: 'Connexion à Mon Bureau Numérique impossible', body: res.msg.slice(0, 200), tag: 'ent-erreur', url: './#notes' });
        f.notified = !dry;
      }
      state.failure = f;
      if (res.auth) { upd.statut = 'expiré'; upd.erreur = res.msg; }
    } else {
      if (state.failure && state.failure.notified) {
        await sendNotification(uid, 'connexion ENT rétablie', { title: 'Connexion à Mon Bureau Numérique rétablie', body: 'Notes, devoirs et emploi du temps sont de nouveau à jour.', tag: 'ent-erreur', url: './#notes' });
      }
      state.failure = null;
      upd.last_ok_at = nowIso();
      upd.erreur = null;
    }
    if (shareFrom && uid === shareFrom && res.edt) res.summary.partage = await share(res.edt, res.agenda || { items: [] }, res.colles);
    if (!dry) {
      upd.state_enc = seal(uid, 'state', state);
      const saved = await api('PATCH', '/rest/v1/ent_accounts?user_id=eq.' + uid + '&token_gen=eq.' + acc.gen, upd, { Prefer: 'return=representation' });
      if (!saved.length && !(await accountRow(uid))) {
        // ENT déconnecté pendant le passage : ce qui vient d'être écrit est effacé aussi.
        log(ref(uid) + ' ENT déconnecté pendant le passage : nettoyage.');
        await cleanupUserData(uid);
        return 'déconnecté';
      }
    }
    const resume = { ...res.summary, ecrits: written };
    log(ref(uid) + ' documents écrits :', written.length ? written.join(', ') : 'aucun (rien n\'a changé)');
    await finishRuns(runs, res.ok ? 'terminé' : 'erreur', res.ok ? null : res.msg, resume);
    return res.ok ? 'ok' : (res.auth ? 'expiré' : 'erreur');
  } finally {
    await release(uid);
  }
}

async function shareSource() {
  const from = shareCfg().from;
  if (!from) return null;
  const p = await profileOf(from);
  return p ? p.id : null;
}

async function run() {
  await cleanStaleRuns();
  const shareFrom = await shareSource();
  if (args.includes('--all')) {
    await processPurges();
    let accounts = await api('GET', '/rest/v1/ent_accounts?select=user_id&statut=eq.actif&order=last_try_at.asc.nullsfirst');
    if (opt('--only')) {
      const p = await profileOf(opt('--only'));
      accounts = accounts.filter((a) => p && a.user_id === p.id);
      if (!accounts.length) die('Ce compte n\'a pas d\'ENT connecté (ou il a expiré).');
    }
    log('Passage du minuteur :', accounts.length, 'compte(s), un à la fois.');
    const count = {};
    for (let i = 0; i < accounts.length; i++) {
      if (i) await sleep(PAUSE_MS);
      let r;
      try { r = await syncOne(accounts[i].user_id, 'auto', shareFrom); } catch (e) { r = 'erreur'; log(ref(accounts[i].user_id) + ' ERREUR', String(e.message).slice(0, 300)); }
      count[r] = (count[r] || 0) + 1;
    }
    log('Fin du passage :', JSON.stringify(count));
    if (count.erreur) process.exitCode = 1;
    return;
  }
  // Demandes du site (bouton « Actualiser », première synchronisation après connexion).
  for (let loop = 0; loop < 20; loop++) {
    const rows = await api('GET', '/rest/v1/sync_runs?select=user_id&statut=eq.en_attente&order=id.asc');
    const users = [...new Set(rows.map((r) => r.user_id))];
    if (!users.length) { if (!loop) log('Aucune demande en attente : rien à faire.'); return; }
    for (const uid of users) {
      try { await syncOne(uid, 'manuel', shareFrom); } catch (e) { log(ref(uid) + ' ERREUR', String(e.message).slice(0, 300)); process.exitCode = 1; }
    }
    if (dry) return;
  }
}

// ---------- Connexion d'un compte (retour du favori) ----------
const LINK_ERRORS = {
  expired: 'Code de connexion expiré ou déjà utilisé : recharge la page blanche de MBN, puis touche à nouveau le favori.',
  unreadable: 'Code de connexion illisible : recommence depuis Réglages › Mon ENT.',
  school: 'Ce compte ENT n\'est pas celui du lycée de la classe.',
  parent: 'C\'est un compte parent : connecte ton propre compte élève.',
  taken: 'Ce compte ENT est déjà relié à un autre compte Flashcards.',
};
async function processLinks() {
  const rows = await api('GET', '/rest/v1/ent_links?select=id&statut=eq.en_attente&order=id.asc');
  if (!rows.length) log('Aucune connexion en attente.');
  for (const r of rows) {
    try { await processLink(r.id); } catch (e) { log('Connexion : ERREUR', String(e.message).slice(0, 300)); process.exitCode = 1; }
  }
}
async function processLink(id) {
  const [row] = await api('PATCH', '/rest/v1/ent_links?id=eq.' + id + '&statut=eq.en_attente', { statut: 'en_cours' }, { Prefer: 'return=representation' });
  if (!row) return; // prise par un autre passage
  const uid = row.user_id;
  // Le code chiffré est effacé de la base tout de suite, quoi qu'il arrive ensuite.
  await api('PATCH', '/rest/v1/ent_links?id=eq.' + id, { code_enc: null }, { Prefer: 'return=minimal' });
  const finish = (statut, erreur) => api('PATCH', '/rest/v1/ent_links?id=eq.' + id, { statut, erreur: erreur || null, finished_at: nowIso() }, { Prefer: 'return=minimal' });
  const fail = async (key, detail) => { log(ref(uid) + ' connexion refusée :', key + (detail ? ' (' + String(detail).slice(0, 120) + ')' : '')); await finish('erreur', LINK_ERRORS[key] || key); };
  log(ref(uid) + ' connexion de l\'ENT reçue.');
  let code;
  try {
    code = crypto.privateDecrypt({ key: linkPrivateKey(), padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(row.code_enc || '', 'base64')).toString('utf8');
  } catch (e) { return fail('unreadable', e.message); }
  if (!/^OC-[A-Za-z0-9._-]{8,400}$/.test(code)) return fail('unreadable', 'format');
  if (Date.now() - new Date(row.submitted_at).getTime() > 5 * 60000) return fail('expired', 'arrivé trop tard');

  const school = readSchool();
  const { Skolengo, REDIRECT_URI } = require('scolengo-api');
  let tokenSet;
  try {
    const oid = await oidClient(school);
    tokenSet = completeTokenSet(await oid.callback(REDIRECT_URI, { code }), null);
  } catch (e) {
    const err = String((e && (e.error || e.message)) || e);
    return fail(/invalid_grant|expired|invalid_request/i.test(err) ? 'expired' : 'Échange du code impossible (' + err.slice(0, 100) + ').', err);
  }
  if (!tokenSet.refresh_token) { await revokeTokens(school, tokenSet); return fail('Mon Bureau Numérique n\'a pas donné de jeton durable : réessaie.'); }
  const user = new Skolengo(null, school, tokenSet);
  let sub, info;
  try {
    sub = user.getTokenClaims().sub;
    info = await user.getUserInfo();
  } catch (e) { await revokeTokens(school, tokenSet); return fail('Compte ENT illisible (' + String(e.message).slice(0, 100) + ').', e.message); }
  if (info && info.school && info.school.id && info.school.id !== school.id) { await revokeTokens(school, tokenSet); return fail('school'); }
  if (info && Array.isArray(info.students) && info.students.length) { await revokeTokens(school, tokenSet); return fail('parent'); }
  const eref = entRef(sub);
  const other = await api('GET', '/rest/v1/ent_accounts?select=user_id&ent_ref=eq.' + eref + '&user_id=neq.' + uid);
  if (other.length) { await revokeTokens(school, tokenSet); return fail('taken'); }

  const prev = (await api('GET', '/rest/v1/ent_accounts?select=token_enc,token_gen,ent_ref,state_enc&user_id=eq.' + uid))[0] || null;
  const fields = {
    ent_ref: eref, token_enc: seal(uid, 'token', tokenSet), statut: 'actif', erreur: null,
    consent_version: row.consent_version, consented_at: row.created_at, connected_at: nowIso(), refreshed_at: nowIso(), busy_until: null,
  };
  if (prev) {
    // Même compte ENT qu'avant : on garde les notes et devoirs déjà connus (pas de rafale de notifications).
    await api('PATCH', '/rest/v1/ent_accounts?user_id=eq.' + uid, { ...fields, token_gen: prev.token_gen + 1, state_enc: prev.ent_ref === eref ? prev.state_enc : null }, { Prefer: 'return=minimal' });
    try { await revokeTokens(school, unseal(uid, 'token', prev.token_enc)); } catch (e) { /* ancien jeton illisible ou déjà mort */ }
  } else {
    await api('POST', '/rest/v1/ent_accounts', { user_id: uid, ...fields, token_gen: 1 }, { Prefer: 'return=minimal' });
  }
  fs.rmSync(spoolFile(uid), { force: true });
  const prof = await profileById(uid);
  if (prof) await api('PATCH', '/rest/v1/profiles?id=eq.' + uid, { features: { ...(prof.features || {}), edt: true, notes: true } }, { Prefer: 'return=minimal' });
  await finish('terminé');
  log(ref(uid) + ' ENT connecté' + (prev ? ' (reconnexion)' : '') + '.');
  // Première synchronisation tout de suite (le serveur l'attrape en direct dans sync_runs).
  await api('POST', '/rest/v1/sync_runs', { user_id: uid, source: 'connexion' }, { Prefer: 'return=minimal' });
}

// ---------- Déconnexion : révocation et nettoyage ----------
async function cleanupUserData(uid) {
  for (const p of ['edt/edt.json', 'edt/notes.json', 'edt/notes-history.json']) {
    await api('DELETE', '/rest/v1/docs?user_id=eq.' + uid + '&path=eq.' + q(p), undefined, { Prefer: 'return=minimal' });
  }
  await api('DELETE', '/rest/v1/sync_runs?user_id=eq.' + uid, undefined, { Prefer: 'return=minimal' });
  let items = 0, docs = 0;
  await mutateDoc(uid, 'agenda.json', null, (ag) => {
    if (!ag || !Array.isArray(ag.items)) return false;
    const keep = ag.items.filter((it) => it.src !== 'ent');
    items = ag.items.length - keep.length;
    ag.items = keep;
    return items > 0;
  });
  await mutateDoc(uid, 'classeur/index.json', null, (idx) => {
    if (!idx || !Array.isArray(idx.docs)) return false;
    const keep = idx.docs.filter((d) => d.src !== 'ent');
    docs = idx.docs.length - keep.length;
    idx.docs = keep;
    return docs > 0;
  }, (o) => JSON.stringify(o, null, 2) + '\n');
  const files = [...(await storedFiles(uid, 'classeur/files/')).keys()].filter((f) => /^classeur\/files\/ent-/.test(f))
    .concat([...(await storedFiles(uid, 'edt/files/')).keys()]);
  for (let i = 0; i < files.length; i += 100) {
    await api('DELETE', '/storage/v1/object/files', { prefixes: files.slice(i, i + 100).map((f) => uid + '/' + f) });
  }
  log(ref(uid) + ' données ENT effacées : ' + items + ' élément(s) du calendrier, ' + docs + ' document(s) du classeur, ' + files.length + ' fichier(s).');
}
async function processPurges() {
  const rows = await api('GET', '/rest/v1/ent_purges?select=id,user_id,token_enc&order=id.asc');
  for (const r of rows) {
    try {
      if (r.token_enc) {
        let t = null;
        try { t = unseal(r.user_id, 'token', r.token_enc); } catch (e) { log(ref(r.user_id) + ' jeton à révoquer illisible.'); }
        if (t) log(ref(r.user_id) + ' jeton ' + ((await revokeTokens(readSchool(), t)) ? 'révoqué chez MBN.' : 'non révoqué (il expirera seul).'));
      }
      fs.rmSync(spoolFile(r.user_id), { force: true });
      // Reconnecté entre-temps : les nouvelles données sont gardées.
      if (!(await accountRow(r.user_id))) await cleanupUserData(r.user_id);
      await api('DELETE', '/rest/v1/ent_purges?id=eq.' + r.id, undefined, { Prefer: 'return=minimal' });
    } catch (e) { log(ref(r.user_id) + ' nettoyage : ERREUR', String(e.message).slice(0, 300)); process.exitCode = 1; }
  }
  if (!rows.length && cmd === 'purge') log('Aucune déconnexion en attente.');
}

// ---------- Clés et reprise de l'ancien jeton ----------
function keysCmd() {
  const env = readEnvFile();
  const add = [];
  if (Buffer.from(env.ENT_TOKEN_KEY || '', 'base64').length !== 32) add.push('ENT_TOKEN_KEY=' + crypto.randomBytes(32).toString('base64'));
  let priv = env.ENT_LINK_PRIVATE_KEY;
  if (!priv) {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    priv = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
    add.push('ENT_LINK_PRIVATE_KEY=' + priv);
  }
  if (add.length) {
    const text = fs.readFileSync(ENV_FILE, 'utf8').replace(/\n*$/, '\n') + add.join('\n') + '\n';
    writePrivate(ENV_FILE, text);
    log('Ajouté à ' + ENV_FILE + ' :', add.map((l) => l.split('=')[0]).join(', '));
  } else log('Clés déjà présentes dans ' + ENV_FILE + '.');
  const pub = crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.from(priv, 'base64'), format: 'der', type: 'pkcs8' }));
  log('Clé publique (à mettre dans js/entlink.js) :');
  log(pub.export({ format: 'der', type: 'spki' }).toString('base64'));
}
async function migrate() {
  const username = opt('--username');
  if (!username) die('Précise --username <identifiant Flashcards>.');
  checkPrivate(OLD_TOKEN_FILE);
  const tok = readJson(OLD_TOKEN_FILE);
  if (!tok || !tok.tokenSet || !tok.school) die('Pas d\'ancien jeton (' + OLD_TOKEN_FILE + ').');
  const prof = await profileOf(username);
  if (!prof) die('Compte introuvable : ' + username);
  if (!fs.existsSync(SCHOOL_FILE)) { writePrivate(SCHOOL_FILE, tok.school); log('Lycée enregistré dans', SCHOOL_FILE); }
  const { Skolengo } = require('scolengo-api');
  const sub = new Skolengo(null, tok.school, tok.tokenSet).getTokenClaims().sub;
  const state = readJson(OLD_STATE_FILE) || emptyState();
  const uid = prof.id;
  if (await accountRow(uid)) die('Ce compte a déjà un ENT connecté.');
  await api('POST', '/rest/v1/ent_accounts', {
    user_id: uid, ent_ref: entRef(sub), token_enc: seal(uid, 'token', tok.tokenSet), token_gen: 1, state_enc: seal(uid, 'state', state),
    statut: 'actif', consent_version: CONSENT_VERSION, consented_at: nowIso(), connected_at: nowIso(), refreshed_at: tok.refreshedAt ? new Date(tok.refreshedAt).toISOString() : null,
  }, { Prefer: 'return=minimal' });
  const share = readJson(SHARE_FILE);
  if (share && !share.from) { writePrivate(SHARE_FILE, { from: prof.username, ...share }); log('Partage : source', prof.username, 'ajoutée à', SHARE_FILE); }
  // L'ancien jeton est gardé à côté, illisible pour les autres, le temps de vérifier ; à supprimer ensuite.
  fs.renameSync(OLD_TOKEN_FILE, OLD_TOKEN_FILE + '.migré');
  if (fs.existsSync(OLD_STATE_FILE)) fs.renameSync(OLD_STATE_FILE, OLD_STATE_FILE + '.migré');
  log('Jeton de', prof.username, 'chiffré dans ent_accounts (' + ref(uid) + ').', 'Anciens fichiers renommés en *.migré.');
}
async function status() {
  const rows = await api('GET', '/rest/v1/ent_accounts?select=user_id,statut,connected_at,refreshed_at,last_try_at,last_ok_at,busy_until&order=connected_at.asc');
  const at = (s) => (s ? new Date(s).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'short', timeStyle: 'short' }) : '–');
  log(rows.length + ' compte(s) avec ENT connecté.');
  for (const r of rows) log(ref(r.user_id), r.statut.padEnd(6), '· connecté', at(r.connected_at), '· jeton renouvelé', at(r.refreshed_at), '· dernier essai', at(r.last_try_at), '· dernier succès', at(r.last_ok_at), r.busy_until && new Date(r.busy_until) > new Date() ? '· EN COURS' : '');
  const links = await api('GET', '/rest/v1/ent_links?select=statut&created_at=gt.' + q(new Date(Date.now() - day).toISOString()));
  const purges = await api('GET', '/rest/v1/ent_purges?select=id');
  log('Connexions des dernières 24 h :', JSON.stringify(links.reduce((a, l) => ({ ...a, [l.statut]: (a[l.statut] || 0) + 1 }), {})), '· déconnexions en attente :', purges.length);
}

const commands = { run, link: processLinks, purge: processPurges, keys: keysCmd, migrate, status };
if (!commands[cmd]) die('commande inconnue. Usage : run --all | run --source manuel | link | purge | keys | migrate --username <id> | status');
try {
  await commands[cmd]();
} catch (err) {
  console.error('ERREUR ' + err.message);
  process.exitCode = 1;
}
