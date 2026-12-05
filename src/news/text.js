// Extraction des termes d'un article pour le regroupement par sujet.
// Termes = mots significatifs (pluriels simplifiés) + bigrammes du titre (« jensen huang », « fort hood »).
import { normalizeText } from '../lib/normalize.js';

export const NEWS_STOPWORDS = new Set(`
a about above after again against all also am amid an and any are as at be because been before being below between both
but by can could did do does doing down during each few for from further had has have having he her here hers herself him
himself his how i if in into is it its itself just me more most my myself no nor not now of off on once only or other our
ours out over own same she should so some such than that the their theirs them themselves then there these they this those
through to too under until up very was we were what when where which while who whom why will with would you your yours
yourself says say said new news report reports reported video watch live update updates latest breaking via per get gets got
make makes made take takes took one two three first last year years day days week weeks month time times people man woman
back way still could like look looks show shows set sets amp vs us after before according may might must shall
`.trim().split(/\s+/));

function stem(w) {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

function words(text) {
  return normalizeText(text)
    .split(' ')
    .filter((w) => w.length >= 2 && !/^\d+$/.test(w) && !NEWS_STOPWORDS.has(w))
    .map(stem);
}

// Bigrammes de mots consécutifs non vides (sur le texte brut, en sautant les stopwords).
function bigrams(text) {
  const toks = normalizeText(text).split(' ');
  const out = [];
  for (let i = 0; i < toks.length - 1; i++) {
    const a = toks[i];
    const b = toks[i + 1];
    if (a.length < 2 || b.length < 2 || NEWS_STOPWORDS.has(a) || NEWS_STOPWORDS.has(b) || /^\d+$/.test(a) || /^\d+$/.test(b)) continue;
    out.push(`${stem(a)} ${stem(b)}`);
  }
  return out;
}

// Termes d'un article : titre (poids principal) + texte additionnel limité.
export function articleTerms({ title, summary = '', extraText = '' }) {
  const set = new Set([...words(title), ...bigrams(title)]);
  const extra = `${summary} ${extraText}`.slice(0, 600);
  for (const w of words(extra)) set.add(w);
  for (const b of bigrams(extra)) set.add(b);
  return [...set].slice(0, 80);
}

// Fréquence des termes dans les articles récents (fenêtre glissante par heure), pour pondérer :
// un terme rare (« hippo ») compte plus qu'un terme courant (« trump »).
export class DocFreq {
  constructor(windowHours = 48) {
    this.windowHours = windowHours;
    this.buckets = new Map(); // heure -> { docs, terms: Map }
  }

  add(terms, at = new Date()) {
    const h = Math.floor(at.getTime() / 3600_000);
    let b = this.buckets.get(h);
    if (!b) { b = { docs: 0, terms: new Map() }; this.buckets.set(h, b); this.#prune(h); }
    b.docs++;
    for (const t of terms) b.terms.set(t, (b.terms.get(t) ?? 0) + 1);
  }

  #prune(nowH) {
    for (const h of this.buckets.keys()) if (h < nowH - this.windowHours) this.buckets.delete(h);
  }

  get docs() {
    let n = 0;
    for (const b of this.buckets.values()) n += b.docs;
    return n;
  }

  df(term) {
    let n = 0;
    for (const b of this.buckets.values()) n += b.terms.get(term) ?? 0;
    return n;
  }

  idf(term) {
    // Les bigrammes sont plus spécifiques : léger bonus.
    const base = Math.log((this.docs + 1) / (this.df(term) + 1)) + 1;
    return term.includes(' ') ? base * 1.3 : base;
  }
}

// Termes d'un post court (Bluesky) : mots + bigrammes, pour le comptage de mentions.
export function postTerms(text) {
  return new Set([...words(text), ...bigrams(text)]);
}
