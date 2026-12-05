#!/usr/bin/env python3
"""Assistant de l'onglet Astuces : répond aux messages envoyés sur le site (table astuce_chat_messages).

Écoute les nouveaux messages avec Supabase Realtime (et vérifie quand même toutes les 5 minutes), les traite un par
un avec `claude -p` (modèle FC_ASSISTANT_MODEL, Sonnet par défaut), puis écrit la réponse : un texte et une liste de
brouillons (nouvelle astuce, modification, nouveau paquet) que l'élève valide, modifie ou ignore sur le site.

Ce script n'écrit JAMAIS dans astuces ni astuce_paquets : il les lit pour donner le contexte à Claude, et n'écrit que
par les fonctions asc_terminer / asc_echouer (tools/supabase-astuces-chat.sql). C'est le site qui enregistre un
brouillon validé, avec les règles RLS du compte.

Séparé de pdf-worker.py : un PDF peut occuper ce dernier 25 minutes, un message du chat ne doit pas attendre derrière.

Configuration : ~/.config/flashcards-worker/.env (chmod 600), jamais dans le dépôt :
    SUPABASE_URL=https://xxxx.supabase.co
    ASSISTANT_SECRET_KEY=sb_secret_...     clé secrète dédiée (révocable sans toucher aux autres scripts)
    FC_ASSISTANT_MODEL=sonnet              facultatif
    FC_ASSISTANT_MAX_ASTUCES=300           facultatif : astuces récentes données à Claude
Notifications : server/notify.mjs push (lit SUPABASE_SECRET_KEY et VAPID_PRIVATE_JWK du même fichier).
Lancé par le service systemd flashcards-assistant (voir server/flashcards-assistant.service).
"""
import asyncio
import json
import logging
import os
import re
import shutil
import signal
import stat
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HOME = Path.home()
ENV_FILE = Path(os.environ.get('FC_WORKER_ENV', HOME / '.config/flashcards-worker/.env'))
WORK_ROOT = Path(tempfile.gettempdir()) / 'flashcards-assistant'  # hors de ~ : Claude n'a accès à rien dans ~
PROMPT_FILE = Path(__file__).resolve().parent / 'assistant-prompt.md'
BUCKET = 'astuces-chat'
POLL_SECONDS = 300            # vérification de secours si un message Realtime s'est perdu
TIMEOUT_TEXT = 3 * 60         # délai d'un appel à Claude sans PDF
TIMEOUT_PDF = 8 * 60          # … avec au moins un PDF à lire
HISTORY = 20                  # messages de la conversation donnés à Claude
MAX_FILES = 8                 # pièces jointes données à Claude (les plus récentes d'abord)
MAX_FILES_BYTES = 60 * 1024 * 1024
NOTIFY_DELAY = 8              # secondes : le site a ce temps pour marquer la réponse comme vue
NOTIFY_SCRIPT = Path(__file__).resolve().parent / 'notify.mjs'
NOTIFY_LOCK = HOME / '.cache/flashcards-notify/lock'   # même verrou que flashcards-notify.service
NOTIFY_TIMEOUT = 180
CLEANUP_EVERY = 24 * 3600     # fichiers orphelins du bucket

logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s', stream=sys.stdout)
log = logging.getLogger('assistant')


# ---------- Configuration ----------
def load_env():
    if not ENV_FILE.exists():
        sys.exit(f'Fichier de configuration absent : {ENV_FILE}')
    if ENV_FILE.stat().st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        sys.exit(f'{ENV_FILE} est lisible par d\'autres comptes : lance « chmod 600 {ENV_FILE} ».')
    env = {}
    for line in ENV_FILE.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith('#') and '=' in line:
            k, v = line.split('=', 1)
            env[k.strip()] = v.strip().strip('"\'')
    url, key = env.get('SUPABASE_URL', '').rstrip('/'), env.get('ASSISTANT_SECRET_KEY', '')
    if not url.startswith('https://') or not key:
        sys.exit('SUPABASE_URL et ASSISTANT_SECRET_KEY sont obligatoires dans ' + str(ENV_FILE))
    model = os.environ.get('FC_ASSISTANT_MODEL') or env.get('FC_ASSISTANT_MODEL') or 'sonnet'
    try:
        max_astuces = max(20, int(os.environ.get('FC_ASSISTANT_MAX_ASTUCES') or env.get('FC_ASSISTANT_MAX_ASTUCES') or 300))
    except ValueError:
        max_astuces = 300
    return url, key, model, max_astuces


URL, KEY, MODEL, MAX_ASTUCES = load_env()


# ---------- API Supabase (bibliothèque standard, appelée dans un fil à part) ----------
class ApiError(Exception):
    def __init__(self, status, text):
        super().__init__(f'{status} {text[:300]}')
        self.status = status


def _headers(extra=None):
    h = {'apikey': KEY}
    if KEY.startswith('eyJ'):  # ancienne clé service_role (JWT)
        h['Authorization'] = 'Bearer ' + KEY
    h.update(extra or {})
    return h


def _request(method, path, body=None, headers=None, raw=False):
    data = None
    h = _headers(headers)
    if body is not None:
        data = json.dumps(body).encode()
        h.setdefault('Content-Type', 'application/json')
    req = urllib.request.Request(URL + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            content = res.read()
    except urllib.error.HTTPError as e:
        raise ApiError(e.code, e.read().decode(errors='replace')) from None
    if raw:
        return content
    return json.loads(content) if content else None


async def api(method, path, body=None, headers=None, raw=False):
    return await asyncio.to_thread(_request, method, path, body, headers, raw)


async def rpc(name, body=None):
    return await api('POST', '/rest/v1/rpc/' + name, body or {})


async def get_all(path):
    out = []
    offset = 0
    while True:
        rows = await api('GET', f'{path}&limit=1000&offset={offset}') or []
        out += rows
        if len(rows) < 1000:
            return out
        offset += 1000


def q(v):
    return urllib.parse.quote(str(v), safe='')


def storage_path(path):
    return '/'.join(q(p) for p in path.split('/'))


# ---------- Notifications web (server/notify.mjs push) ----------
_notify_tasks = set()


async def _run_notify(label, *args):
    """Lance notify.mjs ; une erreur est seulement écrite dans le journal, jamais propagée."""
    try:
        NOTIFY_LOCK.parent.mkdir(parents=True, exist_ok=True)
        node = shutil.which('node') or '/usr/bin/node'
        env = {k: os.environ[k] for k in ('HOME', 'USER', 'LOGNAME', 'LANG', 'PATH', 'TZ') if k in os.environ}
        proc = await asyncio.create_subprocess_exec(
            'flock', '-w', '120', str(NOTIFY_LOCK), node, str(NOTIFY_SCRIPT), *args,
            env=env, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), NOTIFY_TIMEOUT)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            log.warning('Notification %s : abandonnée (plus de %d s)', label, NOTIFY_TIMEOUT)
            return
        for line in out.decode(errors='replace').splitlines():
            if line.strip():
                log.info('notify %s : %s', label, line[:300])
        if proc.returncode != 0:
            log.warning('Notification %s : échec (code %s)', label, proc.returncode)
    except asyncio.CancelledError:
        raise
    except Exception as e:
        log.warning('Notification %s : échec (%s)', label, e)


async def notify_if_unread(reply_id, user_id, texte, n_brouillons):
    """La réponse n'a pas été vue dans l'appli après quelques secondes : notification web."""
    try:
        await asyncio.sleep(NOTIFY_DELAY)
        rows = await api('GET', '/rest/v1/astuce_chat_messages?select=lu_at&id=eq.' + q(reply_id))
        if not rows or rows[0].get('lu_at'):
            return
        resume = re.sub(r'\s+', ' ', re.sub(r'[$\\{}]', '', texte)).strip()
        payload = {
            'title': 'L\'assistant a répondu' + (f' ({n_brouillons} brouillon{"s" if n_brouillons > 1 else ""})' if n_brouillons else ''),
            'body': resume[:140] or 'Touche pour voir la réponse.',
            'tag': 'assistant',
            'url': './#assistant',
        }
        await _run_notify('réponse ' + reply_id[:8], 'push', user_id, json.dumps(payload, ensure_ascii=False))
    except asyncio.CancelledError:
        raise
    except Exception as e:
        log.warning('Notification de la réponse %s : échec (%s)', reply_id[:8], e)


def notify_soon(*args):
    t = asyncio.create_task(notify_if_unread(*args))
    _notify_tasks.add(t)
    t.add_done_callback(_notify_tasks.discard)


# ---------- Validation de la réponse de Claude ----------
SECRET_PATTERNS = re.compile(r'sb_secret_|sb_publishable_|eyJhbGciOi|sk-ant-|-----BEGIN')
TYPES_ERREUR = {'CO', 'ME', 'RA', 'RE', 'CA', 'TP'}
LIMITS = {'declencheur': 1000, 'reflexe': 2000, 'exemple': 2000, 'texte': 6000, 'matiere': 80, 'nom': 120, 'raison': 500}
CHAMPS_MODIFIABLES = {'declencheur', 'reflexe', 'exemple', 'type_erreur', 'paquet'}
MAX_BROUILLONS = 10
REF_RE = re.compile(r'^[A-Za-z0-9_-]{1,20}$')


class Invalid(Exception):
    """Réponse de Claude refusée : un nouvel essai lui est demandé avec ce message."""


class AssistantError(Exception):
    """Erreur montrée à l'élève dans le chat."""


def text_field(obj, name, required=False, nullable=False):
    v = obj.get(name)
    if v is None:
        if required:
            raise Invalid(f'« {name} » est obligatoire.')
        return None
    if not isinstance(v, str):
        raise Invalid(f'« {name} » doit être une chaîne de caractères.')
    v = v.strip()
    if not v:
        if required:
            raise Invalid(f'« {name} » ne doit pas être vide.')
        return None if nullable else ''
    if len(v) > LIMITS[name]:
        raise Invalid(f'« {name} » dépasse {LIMITS[name]} caractères.')
    return v


def validate(raw, ctx):
    """ctx : {'astuces': ids existants, 'paquets': {id: (matiere, nom)}}. Renvoie (texte, brouillons)."""
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as e:
        raise Invalid(f'JSON invalide ({e.msg}, ligne {e.lineno}).')
    if not isinstance(data, dict):
        raise Invalid('La racine doit être un objet {"texte": …, "brouillons": […]}.')
    texte = text_field(data, 'texte', required=True)
    items = data.get('brouillons') or []
    if not isinstance(items, list):
        raise Invalid('« brouillons » doit être une liste.')
    if len(items) > MAX_BROUILLONS:
        raise Invalid(f'Au plus {MAX_BROUILLONS} brouillons.')
    if any(not isinstance(b, dict) for b in items):
        raise Invalid('Chaque brouillon doit être un objet.')

    # Paquets proposés d'abord : un paquet qui existe déjà est remplacé par le paquet existant.
    refs, existing_ref = {}, {}
    by_name = {(m.lower(), n.lower()): pid for pid, (m, n) in ctx['paquets'].items()}
    out = []
    for b in items:
        if b.get('type') != 'paquet':
            continue
        ref = b.get('ref')
        if not isinstance(ref, str) or not REF_RE.match(ref) or ref in refs or ref in existing_ref:
            raise Invalid('Chaque brouillon « paquet » doit avoir une « ref » unique (lettres, chiffres, tirets).')
        matiere = text_field(b, 'matiere', required=True)
        nom = text_field(b, 'nom', required=True)
        same = by_name.get((matiere.lower(), nom.lower()))
        if same:
            existing_ref[ref] = same
            continue
        refs[ref] = True
        out.append({'type': 'paquet', 'ref': ref, 'matiere': matiere, 'nom': nom})

    def paquet_value(v, where):
        if v is None:
            return None
        if not isinstance(v, dict):
            raise Invalid(f'{where} : « paquet » doit être {{"id": …}}, {{"ref": …}} ou null.')
        if v.get('id') is not None:
            if v['id'] not in ctx['paquets']:
                raise Invalid(f'{where} : paquet {v["id"]} inconnu (utilise un id de contexte.json).')
            return {'id': v['id']}
        if v.get('ref') is not None:
            if v['ref'] in existing_ref:
                return {'id': existing_ref[v['ref']]}
            if v['ref'] not in refs:
                raise Invalid(f'{where} : la ref de paquet « {v["ref"]} » ne correspond à aucun brouillon « paquet ».')
            return {'ref': v['ref']}
        return None

    def type_value(v, where):
        if v in (None, ''):
            return None
        if v not in TYPES_ERREUR:
            raise Invalid(f'{where} : type_erreur doit être CO, ME, RA, RE, CA, TP ou null.')
        return v

    for i, b in enumerate(items, 1):
        t = b.get('type')
        where = f'Brouillon {i}'
        if t == 'paquet':
            continue
        if t == 'astuce':
            d = {'type': 'astuce',
                 'declencheur': text_field(b, 'declencheur', required=True),
                 'reflexe': text_field(b, 'reflexe', required=True),
                 'exemple': text_field(b, 'exemple', nullable=True),
                 'paquet': paquet_value(b.get('paquet'), where),
                 'type_erreur': type_value(b.get('type_erreur'), where)}
            sim = b.get('ressemble_a')
            if isinstance(sim, str) and sim in ctx['astuces']:
                d['ressemble_a'] = sim
            out.append(d)
        elif t == 'modification':
            aid = b.get('astuce_id')
            if aid not in ctx['astuces']:
                raise Invalid(f'{where} : astuce_id inconnu (utilise un id de contexte.json).')
            champs = b.get('champs')
            if not isinstance(champs, dict) or not champs:
                raise Invalid(f'{where} : « champs » doit contenir au moins un champ modifié.')
            extra = set(champs) - CHAMPS_MODIFIABLES
            if extra:
                raise Invalid(f'{where} : champ(s) non autorisé(s) : {", ".join(sorted(extra))}. '
                              'Seuls declencheur, reflexe, exemple, type_erreur et paquet peuvent être modifiés.')
            c = {}
            for name in ('declencheur', 'reflexe'):
                if name in champs:
                    c[name] = text_field(champs, name, required=True)
            if 'exemple' in champs:
                c['exemple'] = text_field(champs, 'exemple', nullable=True)
            if 'type_erreur' in champs:
                c['type_erreur'] = type_value(champs['type_erreur'], where)
            if 'paquet' in champs:
                c['paquet'] = paquet_value(champs['paquet'], where)
            out.append({'type': 'modification', 'astuce_id': aid, 'champs': c,
                        'raison': text_field(b, 'raison', nullable=True)})
        else:
            raise Invalid(f'{where} : type inconnu « {t} » (astuce, modification ou paquet).')

    for n, d in enumerate(out, 1):
        d['id'] = f'b{n}'
        d['etat'] = 'en_attente'
    dump = json.dumps({'t': texte, 'b': out}, ensure_ascii=False)
    if KEY in dump or SECRET_PATTERNS.search(dump):
        raise AssistantError('Réponse refusée par le serveur (contenu suspect).')
    return texte, out


# ---------- Contexte donné à Claude ----------
def compact(s, n=200):
    s = re.sub(r'\s+', ' ', s or '').strip()
    return s if len(s) <= n else s[:n - 1] + '…'


async def build_context(uid, history):
    paquets = await get_all('/rest/v1/astuce_paquets?select=id,matiere,nom&user_id=eq.' + q(uid) + '&order=matiere.asc,ordre.asc')
    astuces = await get_all('/rest/v1/astuces?select=id,paquet_id,declencheur,reflexe,type_erreur&user_id=eq.' + q(uid)
                            + '&order=created_at.desc')
    by_id = {a['id']: a for a in astuces}
    # Paquets cités dans les 20 derniers messages (nom écrit, brouillons, astuces concernées).
    cited = set()
    blob = ' '.join((m.get('contenu') or '') for m in history).lower()
    for p in paquets:
        if len(p['nom']) >= 3 and p['nom'].lower() in blob:
            cited.add(p['id'])
    for m in history:
        for b in m.get('brouillons') or []:
            for v in (b.get('paquet'), (b.get('champs') or {}).get('paquet')):
                if isinstance(v, dict) and v.get('id'):
                    cited.add(v['id'])
            for aid in (b.get('astuce_id'), b.get('ressemble_a'), b.get('resultat')):
                if aid in by_id and by_id[aid].get('paquet_id'):
                    cited.add(by_id[aid]['paquet_id'])
            if b.get('type') == 'paquet' and b.get('resultat'):
                cited.add(b['resultat'])
    selected = astuces[:MAX_ASTUCES] + [a for a in astuces[MAX_ASTUCES:] if a.get('paquet_id') in cited]
    labels = {p['id']: f"{p['matiere']} › {p['nom']}" for p in paquets}
    contexte = {
        'paquets': [{'id': p['id'], 'matiere': p['matiere'], 'nom': p['nom']} for p in paquets],
        'astuces': [{'id': a['id'], 'paquet': labels.get(a.get('paquet_id')), 'declencheur': compact(a['declencheur']),
                     'reflexe': compact(a['reflexe']), 'type_erreur': a.get('type_erreur')} for a in selected],
        'nb_astuces_total': len(astuces),
    }
    if len(selected) < len(astuces):
        contexte['note'] = (f'Seules les {MAX_ASTUCES} astuces les plus récentes et celles des paquets cités dans la '
                            f'conversation sont listées ({len(selected)} sur {len(astuces)}).')
    ctx = {'astuces': set(by_id), 'paquets': {p['id']: (p['matiere'], p['nom']) for p in paquets}}
    return contexte, ctx, len(selected)


def magic_ok(data, kind):
    if kind == 'pdf':
        return data.startswith(b'%PDF')
    return data.startswith(b'\xff\xd8\xff') or (data[:4] == b'RIFF' and data[8:12] == b'WEBP')


async def download_attachments(history, workdir):
    """Pièces jointes des derniers messages (les plus récentes d'abord) ; renvoie {chemin: nom de fichier local}."""
    files, total, n, has_pdf = {}, 0, 0, False
    for m in reversed(history):
        for pj in m.get('pieces_jointes') or []:
            chemin, kind = pj.get('chemin'), pj.get('type')
            if not chemin or chemin in files or kind not in ('pdf', 'image'):
                continue
            if n >= MAX_FILES or total + (pj.get('taille') or 0) > MAX_FILES_BYTES:
                continue
            try:
                data = await api('GET', f'/storage/v1/object/authenticated/{BUCKET}/' + storage_path(chemin), raw=True)
            except ApiError as e:
                log.warning('Pièce jointe introuvable (%s)', e.status)
                continue
            if not magic_ok(data, kind):
                log.warning('Pièce jointe ignorée : contenu inattendu')
                continue
            n += 1
            ext = 'pdf' if kind == 'pdf' else ('webp' if data[:4] == b'RIFF' else 'jpg')
            name = f'pj-{n}.{ext}'
            (workdir / name).write_bytes(data)
            files[chemin] = name
            total += len(data)
            has_pdf = has_pdf or kind == 'pdf'
    return files, has_pdf


def conversation_json(history, files):
    out = []
    for m in history:
        item = {'role': 'eleve' if m['role'] == 'user' else 'assistant', 'date': (m.get('created_at') or '')[:16],
                'texte': m.get('contenu') or ''}
        if m.get('pieces_jointes'):
            item['pieces_jointes'] = [{'nom': pj.get('nom'), 'type': pj.get('type'), 'fichier': files.get(pj.get('chemin'))}
                                      for pj in m['pieces_jointes']]
        if m.get('brouillons'):
            item['brouillons'] = m['brouillons']
        out.append(item)
    return out


# ---------- Claude ----------
async def run_claude(workdir, prompt, system, timeout):
    settings = {'permissions': {'deny': ['Read(~/**)', 'Write(~/**)', 'Read(/etc/**)', 'Read(/proc/**)'],
                                'allow': [f'Read({workdir}/**)', f'Write({workdir}/reponse.json)']}}
    cmd = ['claude', '-p', prompt, '--model', MODEL, '--append-system-prompt', system,
           '--restricted', '--tools', 'Read,Write', '--allowedTools', 'Read,Write',
           '--strict-mcp-config', '--no-session-persistence', '--output-format', 'json',
           '--settings', json.dumps(settings)]
    # Environnement minimal : la clé Supabase n'est jamais transmise à Claude.
    env = {k: os.environ[k] for k in ('HOME', 'USER', 'LOGNAME', 'LANG', 'PATH', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME') if k in os.environ}
    env['PATH'] = env.get('PATH', '/usr/bin:/bin') + ':' + str(HOME / '.local/bin')
    env['LANG'] = env.get('LANG', 'fr_FR.UTF-8')
    proc = await asyncio.create_subprocess_exec(*cmd, cwd=workdir, env=env, stdin=asyncio.subprocess.DEVNULL,
                                                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                                                start_new_session=True)
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.CancelledError:  # arrêt du service : le message sera repris au redémarrage
        os.killpg(proc.pid, signal.SIGKILL)
        raise
    except asyncio.TimeoutError:
        os.killpg(proc.pid, signal.SIGKILL)
        await proc.wait()
        raise AssistantError(f'L\'assistant a mis trop de temps à répondre (plus de {timeout // 60} minutes). '
                             'Réessaie, éventuellement avec un PDF plus court.')
    text = out.decode(errors='replace')
    info = {}
    try:
        info = json.loads(text)
    except json.JSONDecodeError:
        pass
    summary = str(info.get('result') or err.decode(errors='replace') or text)[:500]
    if proc.returncode != 0 or info.get('is_error'):
        if re.search(r'usage limit|rate limit|limit reached|overloaded|429|529', summary, re.I):
            log.warning('Limite Claude : %s', summary[:200])
            raise AssistantError('Limite d\'utilisation de Claude atteinte pour l\'instant : réessaie un peu plus tard.')
        log.error('claude a échoué (code %s) : %s', proc.returncode, summary)
        raise AssistantError('L\'assistant n\'a pas pu répondre (erreur sur le serveur). Réessaie.')
    log.info('claude : %s tours, %.0f s', info.get('num_turns'), (info.get('duration_ms') or 0) / 1000)


PROMPT = ('Réponds au DERNIER message de conversation.json en suivant tes consignes. Lis d\'abord conversation.json '
          'et contexte.json, puis les pièces jointes utiles (pj-*). Écris ta réponse dans reponse.json, '
          'puis ne réponds rien d\'autre que « fini ».')


# ---------- Traitement d'un message ----------
async def process(msg, system):
    mid, uid = msg['id'], msg['user_id']
    started = time.monotonic()
    WORK_ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    workdir = Path(tempfile.mkdtemp(prefix='msg-', dir=WORK_ROOT))
    try:
        rows = await api('GET', '/rest/v1/astuce_chat_messages?select=id,role,contenu,pieces_jointes,brouillons,statut,created_at'
                         f'&user_id=eq.{q(uid)}&created_at=lte.{q(msg["created_at"])}&order=created_at.desc&limit={HISTORY + 10}')
        # Messages en erreur (sauf celui-ci) : sans réponse, ils n'apportent rien à la conversation.
        history = [m for m in reversed(rows or []) if m['id'] == mid or m.get('statut') != 'erreur'][-HISTORY:]
        contexte, ctx, n_ctx = await build_context(uid, history)
        files, has_pdf = await download_attachments(history, workdir)
        (workdir / 'conversation.json').write_text(json.dumps(conversation_json(history, files), ensure_ascii=False, indent=1))
        (workdir / 'contexte.json').write_text(json.dumps(contexte, ensure_ascii=False, indent=1))
        log.info('Message %s : %d messages, %d astuces sur %d, %d pièce(s) jointe(s)%s',
                 mid[:8], len(history), n_ctx, contexte['nb_astuces_total'], len(files), ' (PDF)' if has_pdf else '')
        timeout = TIMEOUT_PDF if has_pdf else TIMEOUT_TEXT
        prompt, result = PROMPT, None
        for attempt in (1, 2):
            out = workdir / 'reponse.json'
            out.unlink(missing_ok=True)
            await run_claude(workdir, prompt, system, timeout)
            try:
                if not out.is_file():
                    raise Invalid('Le fichier reponse.json n\'a pas été écrit.')
                result = validate(out.read_text(errors='replace'), ctx)
                break
            except Invalid as e:
                log.warning('Message %s : réponse invalide (essai %d) : %s', mid[:8], attempt, e)
                if attempt == 2:
                    raise AssistantError('L\'assistant a produit une réponse illisible. Réessaie.')
                prompt = (PROMPT + f'\n\nATTENTION : ta réponse précédente était refusée : {e} '
                          'Écris un nouveau reponse.json valide et conforme au format demandé.')
        texte, brouillons = result
        reply_id = await rpc('asc_terminer', {'p_id': mid, 'p_texte': texte, 'p_brouillons': brouillons})
        if not reply_id:
            log.info('Message %s : conversation supprimée entre-temps, réponse abandonnée', mid[:8])
            return
        log.info('Message %s : réponse en %.0f s, %d brouillon(s)', mid[:8], time.monotonic() - started, len(brouillons))
        notify_soon(reply_id, uid, texte, len(brouillons))
    except AssistantError as e:
        log.warning('Message %s en erreur : %s', mid[:8], e)
        await rpc('asc_echouer', {'p_id': mid, 'p_erreur': str(e)})
    except asyncio.CancelledError:
        raise
    except Exception:
        log.exception('Message %s : erreur inattendue', mid[:8])
        await rpc('asc_echouer', {'p_id': mid, 'p_erreur': 'Erreur inattendue sur le serveur. Réessaie plus tard.'})
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


# ---------- Nettoyage du bucket ----------
async def cleanup():
    """Supprime les fichiers envoyés il y a plus de 24 h et cités par aucun message (envoi abandonné, conversation effacée)."""
    names = await rpc('asc_orphelins', {'p_limit': 500}) or []
    removed = 0
    for name in names:
        try:
            await api('DELETE', f'/storage/v1/object/{BUCKET}/' + storage_path(name))
            removed += 1
        except ApiError as e:
            if e.status not in (400, 404):
                log.warning('Fichier orphelin non supprimé : %s', e)
    if names:
        log.info('Nettoyage : %d fichier(s) orphelin(s) supprimé(s)', removed)


# ---------- File d'attente ----------
wake = asyncio.Event()


async def worker():
    system = PROMPT_FILE.read_text()
    # Un message « en_cours » au démarrage a été interrompu (arrêt ou plantage) : on le reprend.
    stale = await api('PATCH', '/rest/v1/astuce_chat_messages?statut=eq.en_cours', {'statut': 'en_attente', 'started_at': None},
                      {'Prefer': 'return=representation'})
    if stale:
        log.info('%d message(s) interrompu(s) remis en attente', len(stale))
    last_cleanup = 0
    while True:
        wake.clear()
        try:
            while True:
                rows = await rpc('asc_prendre_suivant')
                if not rows:
                    break
                await process(rows[0], system)
            if time.time() - last_cleanup > CLEANUP_EVERY:
                await cleanup()
                last_cleanup = time.time()
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception('Erreur dans la file d\'attente, nouvel essai dans 1 minute')
            await asyncio.sleep(60)
            continue
        try:
            await asyncio.wait_for(wake.wait(), POLL_SECONDS)
        except asyncio.TimeoutError:
            pass


# ---------- Realtime (protocole Phoenix sur WebSocket) ----------
async def realtime():
    try:
        from websockets.asyncio.client import connect
    except ImportError:
        from websockets import connect
    ws_url = URL.replace('https://', 'wss://') + '/realtime/v1/websocket?vsn=1.0.0&apikey=' + q(KEY)
    delay = 2
    while True:
        try:
            async with connect(ws_url, open_timeout=20, ping_interval=None, max_size=2**22) as ws:
                ref = 1
                payload = {'config': {'broadcast': {'self': False}, 'presence': {'key': ''}, 'private': False,
                                      'postgres_changes': [{'event': 'INSERT', 'schema': 'public', 'table': 'astuce_chat_messages'},
                                                           {'event': 'UPDATE', 'schema': 'public', 'table': 'astuce_chat_messages'}]}}
                if KEY.startswith('eyJ'):
                    payload['access_token'] = KEY
                await ws.send(json.dumps({'topic': 'realtime:assistant-worker', 'event': 'phx_join', 'payload': payload, 'ref': str(ref), 'join_ref': '1'}))

                async def heartbeat():
                    nonlocal ref
                    while True:
                        await asyncio.sleep(25)
                        ref += 1
                        await ws.send(json.dumps({'topic': 'phoenix', 'event': 'heartbeat', 'payload': {}, 'ref': str(ref)}))

                hb = asyncio.create_task(heartbeat())
                try:
                    async for raw in ws:
                        m = json.loads(raw)
                        ev, p = m.get('event'), m.get('payload') or {}
                        if ev == 'phx_reply' and m.get('ref') == '1':
                            if p.get('status') == 'ok':
                                log.info('Realtime : à l\'écoute des messages de l\'assistant')
                                delay = 2
                                wake.set()  # rattrape ce qui serait arrivé pendant la déconnexion
                            else:
                                log.error('Realtime : abonnement refusé : %s', json.dumps(p)[:300])
                        elif ev == 'postgres_changes':
                            # Le contenu des messages n'est jamais écrit dans le journal.
                            if ((p.get('data') or {}).get('record') or {}).get('statut') == 'en_attente':
                                wake.set()
                        elif ev in ('phx_error', 'phx_close') or (ev == 'system' and p.get('status') == 'error'):
                            log.warning('Realtime : %s %s', ev, json.dumps(p)[:300])
                            if ev != 'system':
                                break
                finally:
                    hb.cancel()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.warning('Realtime : connexion perdue (%s)', e.__class__.__name__ + (f' : {e}' if str(e) else ''))
        log.info('Realtime : reconnexion dans %d s', delay)
        await asyncio.sleep(delay)
        delay = min(delay * 2, 300)


async def main():
    if not shutil.which('claude', path=os.environ.get('PATH', '') + ':' + str(HOME / '.local/bin')):
        sys.exit('Commande claude introuvable.')
    if not PROMPT_FILE.is_file():
        sys.exit(f'Consignes introuvables : {PROMPT_FILE}')
    log.info('Démarrage (modèle %s, %d astuces de contexte au plus)', MODEL, MAX_ASTUCES)
    tasks = [asyncio.create_task(worker()), asyncio.create_task(realtime())]
    loop = asyncio.get_running_loop()
    for s in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(s, lambda: [t.cancel() for t in tasks])
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
        for t in done:
            t.result()  # une tâche qui s'arrête = plantage : systemd relance le service
    except asyncio.CancelledError:
        log.info('Arrêt demandé')


if __name__ == '__main__':
    asyncio.run(main())
