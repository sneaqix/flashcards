// Barre de symboles LaTeX : insère au curseur du dernier champ actif, sans lui faire perdre le focus
// (le clavier du téléphone reste ouvert). Réutilisable : attachSymbar(barre, [champs]).
//
// Le curseur se place dans la première paire d'accolades ; un texte sélectionné y est mis.
// Hors d'une formule, le symbole est entouré de $…$ automatiquement.

export const SYMBOLS = [
  { label: '$…$', title: 'Formule', dollar: true },
  { label: 'a⁄b', title: 'Fraction', tex: '\\frac{}{}' },
  { label: '√', title: 'Racine', tex: '\\sqrt{}' },
  { label: 'xⁿ', title: 'Puissance', tex: '^{}' },
  { label: 'xₙ', title: 'Indice', tex: '_{}' },
  { label: '∫ₐᵇ', title: 'Intégrale avec bornes', tex: '\\int_{}^{} ' },
  { label: 'Σ', title: 'Somme', tex: '\\sum_{}^{} ' },
  { label: 'lim', title: 'Limite', tex: '\\lim_{} ' },
  { label: '∞', title: 'Infini', tex: '\\infty' },
  { label: '→', title: 'Tend vers', tex: '\\to' },
  { label: '⇒', title: 'Implique', tex: '\\Rightarrow' },
  { label: '⇔', title: 'Équivaut à', tex: '\\Leftrightarrow' },
  { label: '≤', title: 'Inférieur ou égal', tex: '\\leq' },
  { label: '≥', title: 'Supérieur ou égal', tex: '\\geq' },
  { label: '≠', title: 'Différent', tex: '\\neq' },
  { label: '≈', title: 'Environ égal', tex: '\\approx' },
  { label: 'v⃗', title: 'Vecteur', tex: '\\vec{}' },
  { label: 'α', title: 'alpha', tex: '\\alpha' },
  { label: 'β', title: 'bêta', tex: '\\beta' },
  { label: 'λ', title: 'lambda', tex: '\\lambda' },
  { label: 'θ', title: 'thêta', tex: '\\theta' },
  { label: 'π', title: 'pi', tex: '\\pi' },
  { label: 'ε', title: 'epsilon', tex: '\\varepsilon' },
];

// Vrai si la position `pos` du texte est dans une formule ($…$ ou $$…$$).
export function inMath(text, pos) {
  const s = text.slice(0, pos);
  let inline = false, display = false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; } // \$ : dollar littéral
    if (s[i] !== '$') continue;
    if (s[i + 1] === '$' && !inline) { display = !display; i++; } else if (!display) inline = !inline;
  }
  return inline || display;
}

// Texte à insérer et position du curseur dans ce texte.
export function buildInsert(sym, selected, math) {
  if (sym.dollar) {
    const text = '$' + selected + '$';
    return { text, caret: selected ? text.length : 1 };
  }
  let tex = sym.tex;
  const i = tex.indexOf('{}');
  let caret;
  if (i < 0) {
    // Symbole simple : une espace évite qu'il se colle à la lettre suivante (\pix).
    tex = tex + (math ? ' ' : '');
    caret = tex.length;
  } else {
    tex = tex.slice(0, i + 1) + selected + tex.slice(i + 1);
    caret = i + 1;
    if (selected) {
      // Sélection placée dans la 1re paire : le curseur va dans la suivante, ou à la fin.
      const next = tex.indexOf('{}', i + 1 + selected.length + 1);
      caret = next >= 0 ? next + 1 : tex.length;
    }
  }
  if (!math) {
    tex = '$' + tex.trimEnd() + '$';
    caret = Math.min(caret + 1, tex.length - 1);
  }
  return { text: tex, caret };
}

export function insertSymbol(field, sym) {
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? start;
  const { text, caret } = buildInsert(sym, field.value.slice(start, end), inMath(field.value, start));
  field.setRangeText(text, start, end, 'end');
  field.setSelectionRange(start + caret, start + caret);
  field.dispatchEvent(new Event('input', { bubbles: true })); // aperçu, brouillon…
}

// bar : élément vide qui reçoit les boutons ; fields : zones de texte concernées.
// Sans champ actif, le premier de la liste reçoit le symbole.
export function attachSymbar(bar, fields) {
  let last = fields[0] || null;
  fields.forEach((f) => f.addEventListener('focus', () => { last = f; }));
  bar.classList.add('symbar');
  bar.setAttribute('role', 'toolbar');
  if (!bar.hasAttribute('aria-label')) bar.setAttribute('aria-label', 'Symboles mathématiques');
  bar.innerHTML = '';
  SYMBOLS.forEach((sym) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.gly = '1'; // pas d'animation du premier caractère (js/app.js)
    b.textContent = sym.label;
    b.title = sym.title;
    b.setAttribute('aria-label', sym.title);
    // Le bouton ne prend pas le focus : le champ le garde et le clavier du téléphone reste ouvert.
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => {
      if (!last) return;
      if (document.activeElement !== last) last.focus({ preventScroll: true });
      insertSymbol(last, sym);
    });
    bar.appendChild(b);
  });
}
