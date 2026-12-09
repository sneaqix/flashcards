// Connexion de l'ENT (Mon Bureau Numérique) de chaque compte, sans que le mot de passe ENT passe par l'appli.
// 1. Réglages › Mon ENT : l'élève lit le texte et coche la case ; ent_link_start() donne un secret à usage
//    unique (« state ») glissé dans le lien de connexion de MBN.
// 2. L'élève se connecte sur le site de MBN. MBN répond par une page blanche qui contient le code de
//    connexion (prévu pour l'appli mobile Skolengo, la seule adresse de retour que MBN accepte).
// 3. Le favori « Connexion ENT » lit ce code et revient ici : #ent-code=…&s=… (cette partie de l'adresse
//    n'est jamais envoyée à un serveur, et l'appli l'efface aussitôt).
// 4. L'appli chiffre le code avec la clé publique du serveur de la classe et le dépose (ent_link_submit) ;
//    le serveur l'échange contre les jetons et les range chiffrés. Le site ne voit jamais de jeton.
// La page de retour marche même sans être connecté à l'appli dans ce navigateur (le secret suffit) :
// sur iPhone, le favori s'ouvre dans Safari alors que l'appli de l'écran d'accueil a sa propre session.
import { $, state, setStatus, toast } from './ui.js?v=20261209205633';
import { publicRpc } from './supa.js?v=20261209205633';
import { loadProfile } from './account.js?v=20261209205633';

// Clé publique du serveur (la clé privée n'est que dans son .env) : node server/skolengo-sync.mjs keys
const LINK_PUBLIC_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAz7pMjJqP7eWpZKEhPt9f9+k0Pb5gKXeIdRHWXCSIV660Xqils3JXjyTnwuMutX+tqBhLRRpZqXaN0R7pjEVu0kf4jj3+Bee8LQ4urqYfuuhxEcZ0IudM9BM9fC6n20FR/AhMQMHAxup9vRzUu4Fj4srgymc5nSDXR5BpAmvcgE5cCLrX5u91yC3V6amajgCMSkp1RzffGBmhE4ItE2/9nkMX8DWWhKu9ul0trqRbweQ5mi2BWHWETiweulkTdnBkLUVcrRGPhMoe52j2/J3Ez9BFWN5Jl3fLT/Rk9TCDYvaxlBri2ILM4WDUd4GucBHCexNcBJShiNffNTKPoBPytwIDAQAB';
// Identifiant public de l'appli mobile Skolengo (le même que scolengo-api) et page de connexion de MBN.
const CLIENT_ID = 'SkoApp.Prod.0d349217-9a4e-41ec-9af9-df9e69e09494';
const AUTHORIZE = 'https://sso.monbureaunumerique.fr/oidc/oidcAuthorize';
const CONSENT_VERSION = 1;
const LS_STATE = 'fc.entState';
const CODE_RE = /^OC-[A-Za-z0-9._-]{8,400}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let status = null;       // dernier ent_status()
let statusAt = 0;
let linkState = null;    // secret de la connexion en cours (lien MBN prêt)
let watchTimer = null;
let relink = false;      // « Reconnecter » : connexion refaite sans rien effacer (mêmes notes connues)

const isSupabase = () => !!(state.gh && state.gh.kind === 'supabase');
const lsGet = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* indisponible */ } };
const b64ToBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const bytesToB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const appUrl = () => location.origin + location.pathname.replace(/index\.html$/, '');

// Téléphone : le code arrive dans une page blanche (form_post) que lit le favori.
// Ordinateur : Chrome bloque cette page ; le code est mis dans l'adresse de retour (query), que l'élève
// copie depuis le panneau Réseau et colle dans Réglages › Mon ENT.
const isMobile = () => /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export function mbnUrl(st) {
  return AUTHORIZE + '?' + new URLSearchParams({
    client_id: CLIENT_ID, redirect_uri: 'skoapp-prod://sign-in-callback', response_type: 'code', scope: 'openid',
    response_mode: isMobile() ? 'form_post' : 'query', state: st,
  });
}

// Favori : lit le code (et le secret) dans la page blanche de MBN et revient dans l'appli.
export function bookmarklet() {
  return 'javascript:(()=>{const v=(n)=>{const e=document.querySelector(\'input[name=\'+n+\']\');return e?e.value:\'\'};'
    + 'const c=v(\'code\')||(document.documentElement.innerHTML.match(/OC-[A-Za-z0-9_.-]+/)||[\'\'])[0];'
    + 'if(!c){alert(\'Pas de code de connexion sur cette page. Ouvre le lien depuis Flashcards, Réglages, Mon ENT.\');return}'
    + 'location.href=\'' + appUrl() + '#ent-code=\'+encodeURIComponent(c)+\'&s=\'+encodeURIComponent(v(\'state\'))})()';
}

// ---------- État de la connexion du compte ----------
export async function entStatus(force = false) {
  if (!isSupabase()) return null;
  if (!force && status && Date.now() - statusAt < 60000) return status;
  try {
    status = await state.gh.rpc('ent_status');
    statusAt = Date.now();
  } catch (e) { console.warn('État de l\'ENT non lu', e); }
  return status;
}
export const entConnected = () => !!(status && status.connecte && status.statut === 'actif');
export const entExpired = () => !!(status && status.connecte && status.statut !== 'actif');
export function entSummary() {
  if (!status) return '';
  if (status.suppression_en_cours) return 'Suppression en cours';
  if (entExpired()) return 'À reconnecter';
  return status.connecte ? 'Connecté' : 'Non connecté';
}

const when = (t) => new Date(t).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// ---------- Réglages › Mon ENT ----------
export async function renderEntSettings() {
  const panel = $('entPanel');
  if (!panel) return;
  const st = await entStatus(true);
  panel.hidden = !st || !(st.connecte || st.peut_connecter || st.suppression_en_cours);
  if (panel.hidden) return;
  $('entOn').hidden = !st.connecte;
  $('entConnect').hidden = (entConnected() && !relink) || (!st.connecte && !st.peut_connecter);
  $('entRelink').hidden = !entConnected() || relink;
  $('entOffConfirm').hidden = true;
  if (entConnected()) {
    setStatus('entState', 'ENT connecté depuis le ' + when(st.connecte_le) + (st.dernier_succes ? ' · dernière synchronisation le ' + when(st.dernier_succes) : ' · première synchronisation en cours') + '.', 'ok');
  } else if (entExpired()) {
    setStatus('entState', (st.erreur || 'Ta connexion à Mon Bureau Numérique a expiré.') + ' Tes données sont gardées en attendant.', 'error');
  } else if (st.suppression_en_cours) {
    setStatus('entState', 'Suppression de tes données ENT en cours…');
  } else {
    setStatus('entState', 'ENT non connecté.');
  }
  $('entFavLink').href = bookmarklet();
  paintGo();
  if (st.connecte) loadGroup();
  document.dispatchEvent(new Event('settings-summary'));
}

function paintGo() {
  const go = $('entGo');
  const ok = $('entConsent').checked && !!linkState;
  if (ok) go.href = mbnUrl(linkState); else go.removeAttribute('href');
  go.setAttribute('aria-disabled', String(!ok));
  go.classList.toggle('disabled', !ok);
  $('entCopyUrl').hidden = !ok;
  $('entGoHint').hidden = !ok || !/iPhone|iPad/.test(navigator.userAgent);
}

// Case cochée : on prépare tout de suite le lien (un lien ouvert après une attente serait bloqué par Safari).
async function consentChanged() {
  linkState = null;
  paintGo();
  if (!$('entConsent').checked) return;
  try {
    linkState = await state.gh.rpc('ent_link_start', { p_consent: CONSENT_VERSION });
    lsSet(LS_STATE, linkState);
  } catch (e) {
    $('entConsent').checked = false;
    setStatus('entState', e.message, 'error');
  }
  paintGo();
}

// Pendant que l'élève se connecte dans un autre onglet : on guette la fin (au plus 15 minutes).
function watchConnection() {
  clearInterval(watchTimer);
  const until = Date.now() + 15 * 60000;
  watchTimer = setInterval(async () => {
    if (Date.now() > until || $('view-parametres').hidden) { clearInterval(watchTimer); return; }
    const was = entConnected();
    const before = status && status.connecte_le;
    await entStatus(true);
    if (entConnected() && (!was || relink) && status.connecte_le !== before) {
      clearInterval(watchTimer);
      toast('Ton ENT est connecté.');
      linkState = null;
      relink = false;
      $('entConsent').checked = false;
      await afterConnect();
    }
  }, 4000);
}

async function afterConnect() {
  await loadProfile(); // pages Notes et Emploi du temps
  await renderEntSettings();
}

// Groupe de colle (edt/groupe.json, lu par le serveur).
async function loadGroup() {
  try {
    const f = await state.gh.getFile(state.config.dataRepo, 'edt/groupe.json');
    $('entGroup').value = f ? String(JSON.parse(f.text).group || '') : '';
  } catch (e) { /* sans gravité */ }
}
async function saveGroup() {
  const group = $('entGroup').value;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const f = await state.gh.getFile(state.config.dataRepo, 'edt/groupe.json');
      try {
        await state.gh.putFile(state.config.dataRepo, 'edt/groupe.json', JSON.stringify({ group: group || null }) + '\n', f && f.sha, 'Groupe de colle');
        toast(group ? 'Groupe ' + group + ' enregistré : tes colles arrivent à la prochaine synchronisation.' : 'Groupe de colle retiré.');
        return;
      } catch (e) { if (attempt === 2) throw e; }
    }
  } catch (e) { setStatus('entState', 'Groupe non enregistré : ' + e.message, 'error'); }
}

async function disconnect() {
  $('entOffYes').disabled = true;
  try {
    await state.gh.rpc('ent_disconnect');
    ['fc.edt', 'fc.notes'].forEach((k) => lsSet(k, null));
    toast('ENT déconnecté : tes données sont en cours de suppression.');
    await loadProfile();
  } catch (e) {
    setStatus('entState', 'Déconnexion impossible : ' + e.message, 'error');
  } finally {
    $('entOffYes').disabled = false;
  }
  await renderEntSettings();
}

async function copy(text, done) {
  try { await navigator.clipboard.writeText(text); toast(done); } catch (e) { window.prompt('Copie ce texte :', text); }
}

export function bindEntLink() {
  if (!$('entPanel')) return;
  $('entConsent').addEventListener('change', consentChanged);
  $('entGo').addEventListener('click', (e) => {
    if ($('entGo').getAttribute('aria-disabled') === 'true') { e.preventDefault(); return; }
    watchConnection();
  });
  $('entCopyUrl').addEventListener('click', () => { if (linkState) { copy(mbnUrl(linkState), 'Lien copié : colle-le dans Safari.'); watchConnection(); } });
  $('entFavCopy').addEventListener('click', () => copy(bookmarklet(), 'Favori copié.'));
  // Le bouton du favori sert à le glisser, pas à le lancer ici.
  $('entFavLink').addEventListener('click', (e) => { e.preventDefault(); toast('Glisse ce bouton dans ta barre de favoris (ou utilise « Copier le favori »).'); });
  $('entGroup').addEventListener('change', saveGroup);
  $('entRelink').addEventListener('click', () => { relink = true; renderEntSettings(); });
  $('entOff').addEventListener('click', () => { $('entOffConfirm').hidden = false; });
  $('entOffNo').addEventListener('click', () => { $('entOffConfirm').hidden = true; });
  $('entOffYes').addEventListener('click', disconnect);
  $('entReturnClose').addEventListener('click', () => $('entReturnDlg').close());
  $('entPasteGo').addEventListener('click', () => { pasteCode().catch(() => {}); });
  $('entPasteCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); pasteCode().catch(() => {}); } });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !$('view-parametres').hidden && isSupabase()) renderEntSettings();
  });
}

// ---------- Retour du favori (#ent-code=…) ----------
export const entReturnPending = () => /^#ent-code=/.test(location.hash);

export async function handleEntReturn() {
  if (!entReturnPending()) return false;
  const p = new URLSearchParams(location.hash.slice(1));
  const code = p.get('ent-code') || '';
  const st = p.get('s') || lsGet(LS_STATE) || '';
  // Le code ne reste ni dans l'adresse ni dans l'historique.
  history.replaceState(null, '', location.pathname + location.search + '#parametres');
  return submitCode(code, st);
}

// Code collé à la main (ordinateur : Chrome bloque la page blanche, le code est lu dans l'onglet Réseau).
async function pasteCode() {
  const raw = $('entPasteCode').value;
  const m = raw.match(/OC-[A-Za-z0-9._-]{8,400}/);
  if (!m) { toast('Aucun code commençant par « OC- » dans ce que tu as collé.'); return; }
  // L'adresse collée contient aussi le secret de la connexion (state) : il prime.
  const inUrl = raw.match(/[?&]state=([0-9a-f-]{36})/i);
  const st = (inUrl && inUrl[1]) || linkState || lsGet(LS_STATE) || '';
  if (!UUID_RE.test(st)) { toast('Ouvre d\'abord le lien de connexion (étape 2), puis colle le nouveau code.'); return; }
  $('entPasteCode').value = '';
  await submitCode(m[0], st);
}

// Envoi du code au serveur (favori ou collage) puis suivi jusqu'au résultat.
async function submitCode(code, st) {
  const dlg = $('entReturnDlg');
  const say = (msg, kind) => {
    $('entReturnMsg').textContent = msg;
    $('entReturnMsg').className = 'ent-sync' + (kind === 'busy' ? ' busy' : kind === 'error' ? ' warn' : '');
    $('entReturnClose').hidden = kind === 'busy';
  };
  try { dlg.showModal(); } catch (e) { dlg.setAttribute('open', ''); }
  if (!CODE_RE.test(code)) { say('Code de connexion illisible : recommence depuis Réglages › Mon ENT.', 'error'); return true; }
  if (!UUID_RE.test(st)) { say('Connexion inconnue : ouvre le lien de connexion depuis Réglages › Mon ENT, puis touche à nouveau le favori.', 'error'); return true; }
  say('Envoi du code au serveur de la classe…', 'busy');
  try {
    const key = await crypto.subtle.importKey('spki', b64ToBytes(LINK_PUBLIC_KEY), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
    const sealed = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, new TextEncoder().encode(code));
    await publicRpc('ent_link_submit', { p_state: st, p_code: bytesToB64(sealed) });
  } catch (e) {
    say(e.message || 'Envoi impossible.', 'error');
    return true;
  }
  say('Le serveur de la classe vérifie ta connexion…', 'busy');
  const end = Date.now() + 90000;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 1500));
    let r = null;
    try { r = await publicRpc('ent_link_status', { p_state: st }); } catch (e) { continue; }
    if (r && r.statut === 'terminé') {
      lsSet(LS_STATE, null);
      say('Ton ENT est connecté ! La première synchronisation commence : ton emploi du temps, tes devoirs et tes notes arrivent dans une minute environ.' +
        (isSupabase() ? '' : ' Tu peux revenir dans l\'appli.'), 'ok');
      if (isSupabase()) afterConnect().catch(() => {});
      return true;
    }
    if (r && r.statut === 'erreur') { say(r.erreur || 'Connexion refusée.', 'error'); return true; }
  }
  say('Le serveur de la classe ne répond pas pour l\'instant. Réessaie dans quelques minutes depuis Réglages › Mon ENT.', 'error');
  return true;
}
