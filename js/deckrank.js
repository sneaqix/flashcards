// Ordre de priorité des paquets, propre à chaque compte (settings.deckRank, synchronisé avec la progression).
// Réglages › Ordre des paquets : on glisse les paquets classés, ou on choisit le rang dans la liste.
// Les nouvelles cartes d'une matière sortent d'abord du paquet classé 1er, puis du 2e, etc. (store.js, dailyQueue) ;
// les révisions des cartes déjà vues ne dépendent pas du rang.
import * as S from './store.js?v=20261130065638';
import { $, state, escapeHtml, plural, saveProgress } from './ui.js?v=20261130065638';
import { scheduleSync } from './sync.js?v=20261130065638';

export function ordinal(n) { return n === 1 ? '1er' : n + 'e'; }

// Place le paquet au rang donné (0 = sans priorité) et enregistre.
export function setDeckRank(mat, id, rank) {
  const known = state.chapters.filter((c) => c.matiere === mat).map((c) => c.id);
  const s = state.progress.settings;
  if (S.deckRankOf(s, mat, id) === rank) return;
  state.progress.settings = { ...s, deckRank: S.withDeckRank(s, mat, id, rank, known), updated: Date.now() };
  saveProgress();
  scheduleSync(2000);
  document.dispatchEvent(new Event('settings-summary'));
}

function setOrder(mat, ids) {
  const s = state.progress.settings;
  const all = { ...(s.deckRank || {}) };
  if (ids.length) all[mat] = ids; else delete all[mat];
  state.progress.settings = { ...s, deckRank: all, updated: Date.now() };
  saveProgress();
  scheduleSync(2000);
  document.dispatchEvent(new Event('settings-summary'));
}

// Paquets classés d'une matière qui existent encore, dans l'ordre.
export function rankedDecks(mat) {
  return S.deckRanking(state.progress.settings, mat).map((id) => state.byId.get(id)).filter((c) => c && c.matiere === mat);
}

// Options « Sans priorité / 1er / 2e / … » ; `max` = nombre de rangs possibles.
export function rankOptions(max, cur, none = 'Sans priorité') {
  let html = '<option value="0"' + (cur ? '' : ' selected') + '>' + none + '</option>';
  for (let i = 1; i <= max; i++) html += '<option value="' + i + '"' + (i === cur ? ' selected' : '') + '>' + ordinal(i) + '</option>';
  return html;
}

function freshCount(ch) {
  return S.faces(ch).filter((f) => !S.stateOf(state.progress, f.key)).length;
}

export function deckRankSummary() {
  const n = state.matieres.reduce((k, m) => k + rankedDecks(m.id).length, 0);
  if (!n) return 'Aucun paquet classé';
  const firsts = state.matieres.map((m) => rankedDecks(m.id)[0]).filter(Boolean);
  return firsts.length === 1 && n === 1 ? firsts[0].nom + ' en 1er' : plural(n, 'paquet classé', 'paquets classés');
}

export function renderDeckRank() {
  const box = $('deckRank');
  if (!box) return;
  box.innerHTML = '';
  state.matieres.forEach((m) => {
    if (!m.chapitres.length) return;
    const ranked = rankedDecks(m.id);
    const rankedIds = new Set(ranked.map((c) => c.id));
    const others = m.chapitres.filter((c) => !rankedIds.has(c.id));
    const g = document.createElement('div');
    g.className = 'checkgroup rank-group';
    g.innerHTML = '<b class="rank-mat">' + escapeHtml(m.nom) + '</b><ol class="rank-list"></ol>' +
      (others.length && ranked.length ? '<p class="rank-sep">Sans priorité (après les paquets classés)</p>' : '') + '<ul class="rank-list rank-others"></ul>';
    const ol = g.querySelector('ol'), ul = g.querySelector('ul');
    const row = (ch, cur, max) => {
      const li = document.createElement('li');
      li.className = 'rank-row' + (cur ? ' ranked' : '');
      li.dataset.id = ch.id;
      const fresh = freshCount(ch);
      li.innerHTML = (cur ? '<span class="rank-handle" aria-hidden="true" title="Glisser pour changer l\'ordre">⠿</span>' : '') +
        '<span class="rank-name"><span class="rank-n"></span><span class="sub">' + (fresh ? plural(fresh, 'nouvelle', 'nouvelles') : 'plus de nouvelle carte') + '</span></span>' +
        '<select title="Rang du paquet (— : sans priorité)" aria-label="Rang du paquet ' + escapeHtml(ch.nom) + ' (— : sans priorité)">' + rankOptions(max, cur, '—') + '</select>';
      li.querySelector('.rank-n').textContent = ch.nom;
      li.querySelector('select').addEventListener('change', (e) => {
        setDeckRank(m.id, ch.id, Number(e.target.value));
        renderDeckRank();
      });
      return li;
    };
    ranked.forEach((ch, i) => ol.appendChild(row(ch, i + 1, ranked.length)));
    others.forEach((ch) => ul.appendChild(row(ch, 0, ranked.length + 1)));
    bindDrag(ol, m.id);
    box.appendChild(g);
  });
  if (!box.children.length) box.innerHTML = '<p class="sub">Aucun paquet pour l\'instant.</p>';
}

// Glisser-déposer des paquets classés (souris et doigt) avec la poignée ⠿.
// Le suivi se fait sur la page entière : déplacer la ligne dans la liste fait perdre la capture du pointeur.
function bindDrag(ol, mat) {
  ol.querySelectorAll('.rank-handle').forEach((h) => {
    h.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      const li = h.closest('li');
      e.preventDefault();
      li.classList.add('dragging');
      const before = [...ol.children].map((x) => x.dataset.id).join();
      const move = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        ev.preventDefault();
        const rows = [...ol.children].filter((x) => x !== li);
        const next = rows.find((x) => { const r = x.getBoundingClientRect(); return ev.clientY < r.top + r.height / 2; }) || null;
        if (li.nextElementSibling !== next) ol.insertBefore(li, next);
      };
      const end = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', end);
        document.removeEventListener('pointercancel', end);
        li.classList.remove('dragging');
        const ids = [...ol.children].map((x) => x.dataset.id);
        if (ids.join() !== before) setOrder(mat, ids);
        renderDeckRank();
      };
      document.addEventListener('pointermove', move, { passive: false });
      document.addEventListener('pointerup', end);
      document.addEventListener('pointercancel', end);
    });
  });
}
