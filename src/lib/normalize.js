// Normalisation des noms et tickers, pour que « $B1GGIE », « Biggie » et « BIGGIE » se retrouvent.

const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's' };

// Mots trop courants pour signifier quelque chose seuls (le matcher les pondérera à part).
export const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'for', 'is', 'it', 'by', 'with', 'my', 'your',
  'coin', 'token', 'sol', 'solana', 'pump', 'fun', 'meme', 'official', 'inu', 'ai', 'x',
]);

function baseText(s) {
  return String(s ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // accents
    .toLowerCase();
}

// Texte lisible en minuscules : lettres/chiffres et espaces.
export function normalizeText(s) {
  return baseText(s).replace(/[^a-z0-9]+/g, ' ').trim();
}

// Variante « dé-leet » : 0->o, 1->i, etc. Utile pour les tickers déguisés.
export function deLeet(s) {
  return baseText(s).replace(/[0134578@$]/g, (c) => LEET[c]);
}

// Ticker comparable : sans $, sans espaces ni ponctuation, en majuscules.
export function normalizeSymbol(symbol) {
  return baseText(symbol).replace(/^\$+/, '').replace(/[^a-z0-9]/g, '').toUpperCase();
}

export function normalizeSymbolLeet(symbol) {
  return deLeet(String(symbol ?? '').replace(/^\$+/, '')).replace(/[^a-z]/g, '').toUpperCase();
}

// Mots significatifs d'un texte (dédoublonnés, sans stopwords, au moins 2 caractères).
export function keywords(...texts) {
  const words = new Set();
  for (const t of texts) {
    for (const w of normalizeText(t).split(' ')) {
      if (w.length >= 2 && !STOPWORDS.has(w)) words.add(w);
    }
  }
  return [...words];
}
