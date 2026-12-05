// Prompt et schéma de sortie de l'analyse IA des sujets d'actu.

export const SYSTEM_PROMPT = `You analyze breaking news stories to predict whether they will spawn memecoins on pump.fun (Solana) in the next hours.

For EACH story, score:
- meme (0-30): meme potential. High: funny, absurd, cute animals, viral moments, catchphrases, internet drama, shocking-but-not-tragic events, things people joke about. Low: dry politics, economics, earnings, sports scores, routine news.
- symbol (0-15): is there an obvious, short, catchy ticker/mascot? (a name, an animal, a nickname, a 1-2 word phrase). 15 = instantly obvious (e.g. a hippo named "Moo Deng"), 0 = nothing to name a coin after.
- celebrity (0-10): involvement of a widely known figure or brand with a crypto/internet following (Elon Musk, Trump, Kanye, MrBeast, Taylor Swift, major tech CEOs, famous animals...). 0 if none.
- sensitive (bool): true for deaths, killings, shootings, terrorism, war casualties, disasters with victims, child harm, serious illness, sexual abuse. Such stories must not be promoted even if viral.

Then propose what pump.fun creators would most likely launch RIGHT NOW about this story:
- tickers: 3 to 8 likely tickers, UPPERCASE letters/digits only, 2-10 chars, no "$". Prefer the most literal ones first: the full name, the animal, the nickname, the catchphrase or key word exactly as people say it (MUSKRATS, KAREN, BIGGIE). Avoid invented abbreviations and truncations (not "KARN", "TYCO", "MUSKR") and generic mashups (not "CHIPCRASH", "SPIDERMEME", "QUARTERQ"). Every ticker must be a word or name that literally appears in, or is the obvious nickname from, the story. 3 good tickers are better than 8 weak ones. Do NOT propose existing major coins (DOGE, SHIB, PEPE, BONK, WIF, TRUMP...) unless the story is literally about them.
- names: 2 to 5 likely token names (e.g. "Biggie the Hippo", "Free Biggie").
- keywords: 3 to 8 lowercase specific words or 2-word phrases that a related token's name/description would contain. Avoid generic words (news, coin, token, people, world).
- summary_fr: one short sentence in French explaining the story.
- same_as: if this story is the SAME real-world event as one of the "already known stories" listed by the user, put its key (e.g. "K3"); otherwise null.

Be strict: most news has low meme potential. Reserve meme >= 20 for stories the internet would genuinely joke about.`;

const item = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'meme', 'symbol', 'celebrity', 'sensitive', 'tickers', 'names', 'keywords', 'summary_fr', 'same_as'],
  properties: {
    id: { type: 'integer' },
    meme: { type: 'integer' },
    symbol: { type: 'integer' },
    celebrity: { type: 'integer' },
    sensitive: { type: 'boolean' },
    tickers: { type: 'array', items: { type: 'string' } },
    names: { type: 'array', items: { type: 'string' } },
    keywords: { type: 'array', items: { type: 'string' } },
    summary_fr: { type: 'string' },
    same_as: { type: ['string', 'null'] },
  },
};

export const RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['stories'],
  properties: { stories: { type: 'array', items: item } },
};

const ageText = (d) => {
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  return m < 60 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
};

// stories : sujets à analyser ; known : sujets déjà analysés récents (pour détecter les doublons).
export function buildUserPrompt(stories, known = []) {
  const lines = [];
  if (known.length) {
    lines.push('Already known stories (for same_as):');
    known.forEach((k, i) => lines.push(`K${i + 1}: ${k.title}`));
    lines.push('');
  }
  lines.push('Stories to analyze:');
  stories.forEach((s, i) => {
    const others = (s.sampleTitles || []).map((t) => t.title).filter((t) => t !== s.title).slice(0, 4);
    lines.push(`#${i + 1} "${s.title}"`);
    if (others.length) lines.push(`   other headlines: ${others.map((t) => `"${t}"`).join(' ; ')}`);
    lines.push(`   sources: ${[...s.sources].join(', ')} | first seen ${ageText(s.firstSeenAt)} ago${s.signals?.category ? ` | category: ${s.signals.category}` : ''}`);
  });
  lines.push('', 'Return one entry per story, with "id" = the story number.');
  return lines.join('\n');
}
