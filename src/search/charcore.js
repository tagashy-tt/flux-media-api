'use strict';
/** Comparación tolerante de nombres (igual que charcore.js de los bots). */

const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/['’`.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const loose = (t) => t.replace(/ou/g, 'o').replace(/(.)\1+/g, '$1');
const tokens = (s) => fold(s).split(' ').filter(Boolean).map(loose);

function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before = null; let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (before && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], before[j - 2] + 1); // letras cambiadas de lugar
    }
    before = prev; prev = cur;
  }
  return prev[b.length];
}
const near = (a, b) => a === b || (a.length >= 4 && b.length >= 4 && distance(a, b, a.length >= 8 ? 2 : 1) <= (a.length >= 8 ? 2 : 1));

/** 0–100: qué tan bien coincide la búsqueda con un personaje (sus nombres y sus series). */
function score(q, names, series = '') {
  const qt = tokens(q); if (!qt.length) return 0;
  const st = tokens(series);
  const key = (list) => [...list].sort().join(' ');
  let best = 0;
  (names || []).forEach((name, i) => {
    const nt = tokens(name); if (!nt.length) return;
    const alt = i > 0 ? 3 : 0;
    let s = 0;
    if (key(nt) === key(qt)) s = 100;
    else if (loose(nt.join('')) === loose(qt.join(''))) s = 94;
    else if (qt.every((t) => nt.includes(t))) s = 82 - Math.min(6, nt.length - qt.length);
    else if (qt.every((t) => nt.includes(t) || st.includes(t)) && qt.some((t) => nt.includes(t))) s = 80;
    else if (qt.every((t) => t.length >= 3 && nt.some((n) => n.startsWith(t)))) s = 70;
    else if (qt.every((t) => [...nt, ...st].some((n) => near(t, n))) && qt.some((t) => nt.some((n) => near(t, n)))) s = 62;
    best = Math.max(best, s - alt);
  });
  return best;
}

module.exports = { fold, tokens, score };
