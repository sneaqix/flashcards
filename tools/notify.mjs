// Ancien envoi des rappels par GitHub Actions (workflow du dépôt privé, lancement manuel seulement).
// Les rappels sont désormais envoyés par le serveur : voir server/notify.mjs.
// Usage : node tools/notify.mjs <dossier du dépôt privé> [--dry]
// Lit notifications/config.json, notifications/vapid.json, progress.json, agenda.json et les cartes de ce dépôt.
// Écrit notifications/state.json (rappels déjà envoyés aujourd'hui).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runReminders } from './reminders.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(process.argv[2] || '.');
const dry = process.argv.includes('--dry');

const readJson = (file, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
};

const cfg = readJson(path.join(dataDir, 'notifications/config.json'));
const vapid = readJson(path.join(dataDir, 'notifications/vapid.json'));
if (!cfg || !vapid || !vapid.jwk || !vapid.jwk.d) { console.log('Notifications non configurées.'); process.exit(0); }

const statePath = path.join(dataDir, 'notifications/state.json');
const state = readJson(statePath, {});
const changed = await runReminders({
  cfg, jwk: vapid.jwk, state, dry, event: process.env.EVENT || 'schedule',
  loadData: async () => ({
    index: readJson(path.join(appDir, 'decks/index.json'), { matieres: [] }),
    deck: (file) => readJson(path.join(appDir, 'decks', file)),
    progress: readJson(path.join(dataDir, 'progress.json')),
    agenda: readJson(path.join(dataDir, 'agenda.json'), { items: [] }),
  }),
});
if (changed && !dry) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 1) + '\n');
}
