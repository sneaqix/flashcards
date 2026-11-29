#!/usr/bin/env node
// Synchronisation Skolengo (Mon Bureau Numérique) faite par le serveur de la classe.
// Remplace le robot GitHub (tools/edt.mjs + supa.mjs pull/push/share) et le script du PC (skolengo-pc.ps1).
//
//   node server/skolengo-sync.mjs run [--source auto|manuel] [--dry] [--force-refresh]
//       Renouvelle le jeton ENT si besoin, lit l'emploi du temps, les devoirs (et leurs pièces jointes) et
//       les notes, puis écrit dans le compte seulement ce qui a changé. Partage ensuite l'emploi du temps
//       avec les camarades. Notifications : nouvelle note, nouveau devoir, connexion à l'ENT en échec.
//       --source manuel : traite les demandes du bouton « Actualiser » (rien à faire s'il n'y en a pas).
//       --dry : affiche ce qui changerait, sans rien écrire dans Supabase ni envoyer de notification.
//   node server/skolengo-sync.mjs import --username <identifiant>    (texte de scolengo-token collé sur l'entrée)
//   node server/skolengo-sync.mjs import-supabase --username <identifiant>   (reprend edt/auth.json du compte)
//   node server/skolengo-sync.mjs status
//
// Toujours lancer sous flock (voir server/flashcards-skolengo.service) : une seule synchronisation à la fois,
// sinon deux renouvellements du jeton en même temps en invalideraient un.
//
// Fichiers (dossier ~/.config/flashcards-worker, chmod 600, jamais dans le dépôt) :
//   .env                          SUPABASE_URL, SUPABASE_SECRET_KEY
//   skolengo.json                 jetons ENT + lycée + identifiant du compte (réécrit à chaque renouvellement)
//   skolengo-state.json           notes et devoirs déjà connus (notifications), état de la connexion
//   skolengo-share.json           { "recipients": ["identifiant" | { "user": "...", "group": 3 }] }
//   skolengo-colloscope-groupes.json   { "3": [{ id, date, start, end, mat, teacher, room }] }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONF = process.env.FC_WORKER_DIR || path.join(os.homedir(), '.config/flashcards-worker');
const TOKEN_FILE = path.join(CONF, 'skolengo.json');
const STATE_FILE = path.join(CONF, 'skolengo-state.json');
const SHARE_FILE = path.join(CONF, 'skolengo-share.json');
const GROUPS_FILE = path.join(CONF, 'skolengo-colloscope-groupes.json');
const NOTIFY_LOCK = path.join(os.homedir(), '.cache/flashcards-notify/lock');

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const dry = args.includes('--dry');
const log = (...a) => console.log(...a);
function die(msg) { console.error('ERREUR ' + msg); process.exit(2); }

// ---------- Fichiers privés du serveur ----------
function checkPrivate(file) {
  if (fs.existsSync(file) && fs.statSync(file).mode & 0o077) die(file + ' est lisible par d\'autres comptes : lance « chmod 600 ' + file + ' ».');
}
function loadEnv() {
  const file = path.join(CONF, '.env');
  if (!fs.existsSync(file)) die('Fichier de configuration absent : ' + file);
  checkPrivate(file);
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const i = t.indexOf('=');
    env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  const url = (env.SUPABASE_URL || '').replace(/\/+$/, '');
  if (!url.startsWith('https://') || !env.SUPABASE_SECRET_KEY) die('SUPABASE_URL et SUPABASE_SECRET_KEY sont obligatoires dans ' + file);
  return { url, key: env.SUPABASE_SECRET_KEY };
}
const readJson = (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; } };
// Écriture atomique, lisible seulement par ce compte (un jeton à moitié écrit serait perdu pour de bon).
function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

const ENV = loadEnv();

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

async function profileOf(username) {
  const rows = await api('GET', '/rest/v1/profiles?select=id,username,features&username=eq.' + q(String(username || '').toLowerCase()));
  return rows[0] || null;
}
async function getDoc(uid, p) {
  const rows = await api('GET', '/rest/v1/docs?select=content,version&user_id=eq.' + uid + '&path=eq.' + q(p));
  return rows.length ? rows[0] : null;
}
// Écriture avec contrôle de version (comme le site) : false si le document a changé entre-temps.
async function putDoc(uid, p, content, version) {
  const now = new Date().toISOString();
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

const written = [];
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
    rows.forEach((r) => out.set(prefix + r.name, (r.metadata && r.metadata.size) || null));
    if (rows.length < 1000) return out;
  }
}
async function upload(uid, rel, buf, mime) {
  if (dry) { log('[essai] enverrait le fichier', rel); return; }
  await api('POST', '/storage/v1/object/files/' + uid + '/' + enc(rel), buf, { 'Content-Type': mime || 'application/octet-stream' });
}
async function download(uid, rel) {
  const res = await fetch(ENV.url + '/storage/v1/object/authenticated/files/' + uid + '/' + enc(rel), { headers: { apikey: ENV.key }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error('lecture de ' + rel + ' : ' + res.status);
  return Buffer.from(await res.arrayBuffer());
}

// ---------- Notifications (server/notify.mjs push) ----------
const notifications = [];
function sendNotification(uid, payload) {
  if (dry) { log('[essai] notification :', payload.title, '·', payload.body); return Promise.resolve(); }
  fs.mkdirSync(path.dirname(NOTIFY_LOCK), { recursive: true });
  return new Promise((resolve) => {
    execFile('flock', ['-w', '120', NOTIFY_LOCK, process.execPath, path.join(HERE, 'notify.mjs'), 'push', uid, JSON.stringify(payload)],
      { timeout: 150000, env: { HOME: os.homedir(), PATH: process.env.PATH, LANG: process.env.LANG || 'fr_FR.UTF-8', TZ: 'Europe/Paris' } },
      (err, stdout, stderr) => {
        const out = (String(stdout || '') + String(stderr || '')).trim();
        log('Notification « ' + payload.title + ' » :', err ? 'échec (' + (out || err.message).slice(0, 200) + ')' : (out.split('\n').pop() || 'envoyée').slice(0, 200));
        resolve();
      });
  });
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

// ---------- Partage de l'emploi du temps avec les camarades ----------
async function share(edt, agenda, colles) {
  const cfg = readJson(SHARE_FILE);
  const list = ((cfg && cfg.recipients) || []).map((r) => (typeof r === 'string' ? { user: r, group: null } : r));
  if (!list.length) { log('Partage : aucun compte avec qui partager.'); return 0; }
  const groups = readJson(GROUPS_FILE) || {};
  const ownGroup = colles && colles.group != null ? String(colles.group) : null;
  const today = todayParis();
  const ent = (agenda.items || []).filter((it) => it.src === 'ent' && !it.done && (it.date || '') >= today);
  const ownColles = (agenda.items || []).filter((it) => it.src === 'colloscope' && !it.done && (it.date || '') >= today);
  let changedAccounts = 0;
  for (const r of list) {
    const name = r.user;
    const group = r.group != null ? String(r.group) : ownGroup;
    // Même groupe : mon emploi du temps tel quel ; autre groupe : ses propres colles à la place des miennes.
    let e = edt, shared = [...ownColles, ...ent];
    if (group !== ownGroup) {
      const gc = groups[group] || [];
      if (!gc.length) log('Partage : aucune colle connue pour le groupe ' + group + ' (' + name + ')');
      e = { ...edt, lessons: [...(edt.lessons || []).filter((l) => !l.colle), ...gc.map(colleLesson)].sort((a, b) => a.start.localeCompare(b.start)) };
      shared = [...gc.filter((k) => k.date >= today).map((k) => colleItem(k)), ...ent];
    }
    const prof = await profileOf(name);
    if (!prof) { log('Partage : compte introuvable :', name); continue; }
    const uid = prof.id;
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
    log('Partage ' + name + ' : emploi du temps ' + (changed ? 'mis à jour' : 'inchangé') + ', ' + added + ' élément(s) ajouté(s) au calendrier.');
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
  const d = new Date(due);
  return new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', weekday: 'long', day: 'numeric', month: 'long' }).format(d);
}

// ---------- Synchronisation ----------
async function sync(uid, tok, state) {
  const require = createRequire(path.join(HERE, 'package.json'));
  const { Skolengo } = require('scolengo-api');
  deckIndex = parse(await getDoc(uid, 'decks/index.json'), { matieres: [] });
  const colles = parse(await getDoc(uid, 'edt/colles.json'), null);
  const now = new Date();
  const monday = new Date(now.getTime() - ((now.getDay() + 6) % 7) * day);
  const start = iso(new Date(monday.getTime() - 7 * day));          // semaine précédente
  const end = iso(new Date(monday.getTime() + (8 * 7 - 1) * day)); // et huit semaines à venir
  const summary = {};

  let oidErr = '', user, student, agendas;
  try {
    // Client OpenID Connect (nécessaire pour renouveler le jeton) : quelques essais, l'adresse répond parfois mal.
    let oid = null;
    for (let i = 0; i < 3 && !oid; i++) {
      try { oid = await Skolengo.getOIDClient(tok.school); } catch (e) { oidErr = (e && e.message) || String(e); await new Promise((r) => setTimeout(r, 4000)); }
    }
    if (!oid) log('Client OpenID Connect indisponible (' + tok.school.emsOIDCWellKnownUrl + ') :', oidErr);
    user = new Skolengo(oid, tok.school, tok.tokenSet, {
      onTokenRefresh: (tokenSet) => {
        // Le jeton de renouvellement change à chaque fois : on l'enregistre tout de suite.
        // Comme skolengo-pc.ps1 : champs absents de la réponse repris de l'ancien jeton,
        // durée de validité lue dans le jeton lui-même si le serveur ne la donne pas.
        const old = tok.tokenSet;
        const t = JSON.parse(JSON.stringify(tokenSet));
        for (const k of ['refresh_token', 'id_token', 'scope']) if (!t[k] && old[k]) t[k] = old[k];
        if (!t.token_type) t.token_type = 'Bearer';
        if (!(t.expires_at > Date.now() / 1000)) {
          let exp = 0;
          try { exp = JSON.parse(Buffer.from(String(t.access_token).split('.')[1], 'base64url').toString()).exp || 0; } catch (e) { /* jeton opaque */ }
          t.expires_at = exp > Date.now() / 1000 ? exp : Math.floor(Date.now() / 1000) + 3600;
        }
        tok.tokenSet = t;
        if (user) user.tokenSet = t; // un second renouvellement (réponse 401) repart du jeton complet
        tok.refreshedAt = Date.now();
        writePrivate(TOKEN_FILE, tok);
        log('Jeton ENT renouvelé, valable jusqu\'au', new Date((tok.tokenSet.expires_at || 0) * 1000).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' }) + '.');
      },
    });
    // Renouvelle le jeton s'il expire bientôt (le jeton de renouvellement reste ainsi valide).
    const exp = tok.tokenSet.expires_at || 0;
    if (args.includes('--force-refresh') || exp * 1000 < Date.now() + 10 * 60000) await user.refreshToken();
    student = user.getTokenClaims().sub;
    agendas = await user.getAgenda(student, start, end, 100);
  } catch (e) {
    const status = e && e.response && e.response.status;
    const auth = /invalid_grant|refresh/i.test(String(e && e.message)) || status === 401;
    const msg = auth
      ? 'Jeton expiré ou révoqué : recrée-le avec scolengo-token et importe-le sur le serveur.'
      : 'Échec de la récupération (' + (status ? 'HTTP ' + status : (e && e.message) || e) + ').' + (oidErr ? ' Détail : ' + oidErr : '');
    log('Erreur :', msg);
    // Même sans Skolengo, le colloscope s'applique aux cours déjà connus ; les dernières données restent.
    await saveOwned(uid, 'edt/edt.json', (prev) => {
      const p = prev || { lessons: [], homework: [] };
      const lessons = [...(p.lessons || [])];
      applyColles(lessons, colles);
      lessons.sort((x, y) => x.start.localeCompare(y.start));
      return { ...p, lessons, error: msg, errorAt: p.error === msg && p.errorAt ? p.errorAt : Date.now() };
    });
    await saveOwned(uid, 'edt/notes.json', (prev) => (prev && prev.periods
      ? { ...prev, error: 'Mise à jour impossible : la connexion à Mon Bureau Numérique échoue.', errorAt: prev.errorAt || Date.now() } : null));
    const agenda = await agendaAfter(uid, [], colles);
    summary.partage = await share(parse(await getDoc(uid, 'edt/edt.json'), { lessons: [], homework: [] }), agenda, colles);
    return { ok: false, auth, msg, summary };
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
  log('Cours :', lessons.length, '| devoirs :', homework.length, '| du', start, 'au', end);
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
    log('Notes : échec |', notes.tries.join(' / '));
    await saveOwned(uid, 'edt/notes.json', (prev) => ({ ...(prev || {}), periods: (prev && prev.periods) || [], source: 'api',
      error: 'L\'API de Skolengo ne donne pas encore les notes (panne de leur serveur). Nouvel essai automatique toutes les 4 heures.',
      errorAt: (prev && prev.errorAt) || Date.now(), tries: notes.tries }));
  } else {
    log('Notes :', notes.periods.map((p) => p.label + ' ' + p.subjects.length + ' matières').join(', '));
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
    if (gradesFirst) { log('Premier relevé des notes : ' + grades.length + ' note(s) enregistrée(s) comme déjà connues, aucune notification.'); grades = []; }
    state.gradesInit = true;
    summary.notes = notes.periods.reduce((a, p) => a + p.subjects.reduce((b, s) => b + s.evaluations.length, 0), 0);
  }
  const hwFirst = !state.homeworkInit;
  let hw = newHomework(state, homework);
  if (hwFirst) { log('Premier relevé des devoirs : ' + hw.length + ' devoir(s) enregistré(s) comme déjà connus, aucune notification.'); hw = []; }
  state.homeworkInit = true;
  summary.partage = await share(edt, agenda, colles);

  {
    for (const { s, x } of grades) {
      await sendNotification(uid, {
        title: 'Nouvelle note en ' + subjectName(s.label) + ' : ' + fmtMark(x.mark) + '/' + (x.scale ?? 20),
        body: [x.topic || x.title, x.classAverage != null ? 'moyenne de la classe ' + fmtMark(x.classAverage) : ''].filter(Boolean).join(' · ') || 'Touche pour voir tes notes.',
        tag: 'note-' + String(x.id).slice(0, 40), url: './#notes',
      });
    }
    for (const h of hw) {
      await sendNotification(uid, {
        title: 'Nouveau devoir en ' + subjectName(h.subject),
        body: (h.title || 'Devoir') + ' · pour ' + dueText(h.due),
        tag: 'devoir-' + String(h.id).slice(0, 40), url: './#calendrier',
      });
    }
  }
  summary.nouvelles_notes = grades.length;
  summary.nouveaux_devoirs = hw.length;
  return { ok: true, summary };
}
async function agendaAfter(uid, homework, colles) {
  await mutateDoc(uid, 'agenda.json', { version: 1, items: [], deleted: [] }, agendaMutation(homework, colles));
  return parse(await getDoc(uid, 'agenda.json'), { items: [] });
}

// ---------- Suivi des passages (table sync_runs, lue par le site) ----------
async function startRuns(uid, source) {
  const now = new Date().toISOString();
  if (dry) return { ids: [], source };
  // Passage interrompu (arrêt du serveur) : signalé, pour que le site n'affiche pas « en cours » sans fin.
  await api('PATCH', '/rest/v1/sync_runs?user_id=eq.' + uid + '&statut=eq.en_cours&started_at=lt.' + q(new Date(Date.now() - 20 * 60000).toISOString()),
    { statut: 'erreur', erreur: 'Synchronisation interrompue.', finished_at: now }, { Prefer: 'return=minimal' });
  const claimed = await api('PATCH', '/rest/v1/sync_runs?user_id=eq.' + uid + '&statut=eq.en_attente', { statut: 'en_cours', started_at: now }, { Prefer: 'return=representation' });
  const ids = claimed.map((r) => r.id);
  if (!ids.length && source === 'manuel') return null; // déjà traitée par un autre passage
  if (!ids.length || source === 'auto') {
    const [row] = await api('POST', '/rest/v1/sync_runs', { user_id: uid, source: 'auto', statut: 'en_cours', started_at: now }, { Prefer: 'return=representation' });
    ids.push(row.id);
  }
  return { ids };
}
async function finishRuns(runs, statut, erreur, resume) {
  if (dry || !runs.ids.length) return;
  await api('PATCH', '/rest/v1/sync_runs?id=in.(' + runs.ids.join(',') + ')',
    { statut, erreur: erreur ? String(erreur).slice(0, 500) : null, resume: resume || null, finished_at: new Date().toISOString() }, { Prefer: 'return=minimal' });
}

function readToken() {
  checkPrivate(TOKEN_FILE);
  const tok = readJson(TOKEN_FILE);
  if (!tok || !tok.tokenSet || !tok.tokenSet.refresh_token || !tok.school || !tok.username) {
    die('Pas de jeton ENT sur le serveur (' + TOKEN_FILE + ') : lance « node server/skolengo-sync.mjs import --username <identifiant> ».');
  }
  return tok;
}
function readState() {
  checkPrivate(STATE_FILE);
  const s = readJson(STATE_FILE);
  return { grades: {}, homework: [], failure: null, gradesInit: false, homeworkInit: false, ...(s || {}) };
}

async function run() {
  const source = opt('--source') === 'manuel' ? 'manuel' : 'auto';
  const tok = readToken();
  const prof = await profileOf(tok.username);
  if (!prof) die('Compte introuvable : ' + tok.username);
  const uid = prof.id;
  const runs = await startRuns(uid, source);
  if (!runs) { log('Aucune demande en attente : rien à faire.'); return; }
  log('Synchronisation (' + source + (dry ? ', essai' : '') + ') pour', tok.username);
  const state = readState();
  let res;
  try {
    res = await sync(uid, tok, state);
  } catch (e) {
    log('ERREUR', e.message);
    await finishRuns(runs, 'erreur', 'Erreur du serveur : ' + e.message, null);
    process.exitCode = 1;
    return;
  }
  // Connexion à l'ENT : une seule notification par panne, puis « rétablie ».
  // Le week-end, l'ENT est en sourdine : seul un jeton expiré est signalé.
  if (!res.ok) {
    const f = state.failure || { since: Date.now(), count: 0, notified: false };
    f.count++;
    f.msg = res.msg;
    if (!f.notified && (res.auth || (f.count >= 2 && !inSourdine()))) {
      await sendNotification(uid, { title: 'Connexion à Mon Bureau Numérique impossible', body: res.msg.slice(0, 200), tag: 'ent-erreur', url: './#notes' });
      f.notified = !dry;
    }
    state.failure = f;
  } else {
    if (state.failure && state.failure.notified) {
      await sendNotification(uid, { title: 'Connexion à Mon Bureau Numérique rétablie', body: 'Notes, devoirs et emploi du temps sont de nouveau à jour.', tag: 'ent-erreur', url: './#notes' });
    }
    state.failure = null;
  }
  if (!dry) writePrivate(STATE_FILE, state);
  const resume = { ...res.summary, ecrits: written };
  log('Documents écrits :', written.length ? written.join(', ') : 'aucun (rien n\'a changé)');
  await finishRuns(runs, res.ok ? 'terminé' : 'erreur', res.ok ? null : res.msg, resume);
  if (!res.ok) process.exitCode = 1;
}

// ---------- Jeton ----------
function checkAuth(auth) {
  if (!auth || !auth.tokenSet || !auth.tokenSet.refresh_token || !auth.school || !auth.school.id || !auth.school.emsOIDCWellKnownUrl) {
    die('Jeton incomplet : il faut tout le texte affiché par scolengo-token (tokenSet et school).');
  }
}
async function importToken(auth, username) {
  checkAuth(auth);
  const prof = await profileOf(username);
  if (!prof) die('Compte introuvable : ' + username);
  writePrivate(TOKEN_FILE, { username: prof.username, school: auth.school, tokenSet: auth.tokenSet, importedAt: Date.now() });
  log('Jeton ENT enregistré dans', TOKEN_FILE, 'pour', prof.username + '.');
}
async function importStdin() {
  const username = opt('--username') || (readJson(TOKEN_FILE) || {}).username;
  if (!username) die('Précise --username <identifiant Flashcards>.');
  if (process.stdin.isTTY) log('Colle le texte affiché par scolengo-token, puis Entrée et Ctrl+D :');
  let raw = '';
  for await (const c of process.stdin) raw += c;
  let auth;
  try { auth = JSON.parse(raw.trim()); } catch (e) { die('Ce n\'est pas le texte de scolengo-token (il commence par une accolade « { »).'); }
  await importToken(auth, username);
}
async function importSupabase() {
  const username = opt('--username');
  if (!username) die('Précise --username <identifiant Flashcards>.');
  const prof = await profileOf(username);
  if (!prof) die('Compte introuvable : ' + username);
  const auth = parse(await getDoc(prof.id, 'edt/auth.json'), null);
  if (!auth) die('Pas de document edt/auth.json dans ce compte.');
  await importToken(auth, username);
}
function status() {
  const tok = readJson(TOKEN_FILE);
  if (!tok) { log('Pas de jeton ENT sur le serveur.'); return; }
  const at = (s) => (s ? new Date(s).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' }) : '–');
  log('Compte :', tok.username);
  log('Lycée :', tok.school && tok.school.name);
  log('Jeton d\'accès valable jusqu\'au :', at((tok.tokenSet.expires_at || 0) * 1000));
  log('Dernier renouvellement :', at(tok.refreshedAt), '· importé le', at(tok.importedAt));
  const s = readJson(STATE_FILE);
  log('Notes connues :', s ? Object.keys(s.grades || {}).length : 0, '· devoirs connus :', s ? (s.homework || []).length : 0);
  if (s && s.failure) log('Connexion en échec depuis', at(s.failure.since), '(' + s.failure.count + ' passage(s)) :', s.failure.msg);
}

const commands = { run, import: importStdin, 'import-supabase': importSupabase, status };
if (!commands[cmd]) die('commande inconnue. Usage : run [--source auto|manuel] [--dry] | import --username <id> | import-supabase --username <id> | status');
try {
  await commands[cmd]();
} catch (err) {
  console.error('ERREUR ' + err.message);
  process.exitCode = 1;
}
