// Étape 0 : vérifie que chaque source répond, avec quelle latence et quel contenu.
// Usage :
//   npm run test:sources:free          -> sources gratuites sans clé
//   npm run test:sources               -> tout, y compris Groq / MongoDB / Telegram / Reddit / Helius (.env)
//   node scripts/test-sources.js --send-telegram   -> envoie en plus un message de test sur Telegram

import Parser from 'rss-parser';

try { process.loadEnvFile('.env'); } catch { /* pas de .env : on teste seulement le gratuit */ }

const args = new Set(process.argv.slice(2));
const FREE_ONLY = args.has('--free-only');
const SEND_TELEGRAM = args.has('--send-telegram');
const UA = 'Mozilla/5.0 (track-meme source test)';
const TIMEOUT = 15_000;

const results = [];
const shared = {}; // le mint d'un token pump.fun récupéré en direct, réutilisé par DexScreener/RugCheck/RPC

const rss = new Parser({ timeout: TIMEOUT, headers: { 'User-Agent': UA } });

async function getJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  return res.json();
}

function ageMin(date) {
  const t = new Date(date).getTime();
  return Number.isFinite(t) ? Math.round((Date.now() - t) / 60000) : null;
}

async function run(group, name, fn, { needs } = {}) {
  if (needs) {
    const missing = needs.filter((k) => !process.env[k]);
    if (FREE_ONLY || missing.length) {
      results.push({ group, name, status: 'SKIP', ms: 0, info: FREE_ONLY ? 'mode --free-only' : `manque ${missing.join(', ')}` });
      return;
    }
  }
  const t0 = Date.now();
  try {
    const info = await fn();
    results.push({ group, name, status: 'OK', ms: Date.now() - t0, info });
  } catch (err) {
    results.push({ group, name, status: 'FAIL', ms: Date.now() - t0, info: err.cause?.code || err.message });
  }
}

// ---------- Actualités : RSS ----------
const RSS_FEEDS = [
  ['Google Trends (US)', 'https://trends.google.com/trending/rss?geo=US'],
  ['Google News (US)', 'https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en'],
  ['TMZ', 'https://www.tmz.com/rss.xml'],
  ['Daily Mail', 'https://www.dailymail.co.uk/home/index.rss'],
  ['NY Post', 'https://nypost.com/feed/'],
  ['BBC News', 'https://feeds.bbci.co.uk/news/rss.xml'],
  ['NBC News', 'https://feeds.nbcnews.com/nbcnews/public/news'],
  ['Fox News', 'https://moxie.foxnews.com/google-publisher/latest.xml'],
  ['Cointelegraph', 'https://cointelegraph.com/rss'],
  ['Decrypt', 'https://decrypt.co/feed'],
  ['The Verge', 'https://www.theverge.com/rss/index.xml'],
];

async function testRss(url) {
  const feed = await rss.parseURL(url);
  const items = feed.items || [];
  if (!items.length) throw new Error('flux vide');
  const newest = items.map((i) => ageMin(i.isoDate || i.pubDate)).filter((a) => a !== null).sort((a, b) => a - b)[0];
  if (newest > 24 * 60) throw new Error(`flux abandonné : dernier article il y a ${Math.round(newest / 1440)} jours`);
  return `${items.length} items, plus récent il y a ${newest ?? '?'} min : « ${items[0].title?.slice(0, 60)} »`;
}

// ---------- Actualités : APIs ----------
async function testHackerNews() {
  const ids = await getJson('https://hacker-news.firebaseio.com/v0/newstories.json');
  const item = await getJson(`https://hacker-news.firebaseio.com/v0/item/${ids[0]}.json`);
  return `${ids.length} stories récentes, dernière il y a ${ageMin(item.time * 1000)} min : « ${item.title?.slice(0, 60)} »`;
}

// Sujets tendance Bluesky : public, sans clé. Donne heure de départ, nombre de posts, catégorie.
async function testBlueskyTrends() {
  const data = await getJson('https://public.api.bsky.app/xrpc/app.bsky.unspecced.getTrends?limit=10');
  const trends = data.trends || [];
  if (!trends.length) throw new Error('aucune tendance');
  const t = trends[0];
  return `${trends.length} tendances, ex. « ${t.displayName} » (${t.postCount} posts, ${t.category ?? '?'}, depuis ${ageMin(t.startedAt)} min)`;
}

// Reddit : sans app OAuth, l'API répond 403 et les flux RSS 404/429 (testé le 2026-12-05).
// Créer une app n'est pas possible pour l'instant : test conservé, ignoré sans clés.
async function testRedditOAuth() {
  const basic = Buffer.from(`${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`).toString('base64');
  const tok = await getJson('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': process.env.REDDIT_USER_AGENT },
    body: 'grant_type=client_credentials',
  });
  if (!tok.access_token) throw new Error('pas de token OAuth');
  const data = await getJson('https://oauth.reddit.com/r/news/new?limit=10', {
    headers: { Authorization: `Bearer ${tok.access_token}`, 'User-Agent': process.env.REDDIT_USER_AGENT },
  });
  return `${data.data.children.length} posts via OAuth : « ${data.data.children[0].data.title.slice(0, 60)} »`;
}

// Ouvre un WebSocket, envoie éventuellement un message, collecte pendant `ms` ou jusqu'à `until(msgs)`.
function wsCollect(url, { send, ms, until }) {
  return new Promise((resolve, reject) => {
    const msgs = [];
    const ws = new WebSocket(url);
    const done = (err) => { clearTimeout(timer); try { ws.close(); } catch {} err ? reject(err) : resolve(msgs); };
    const timer = setTimeout(() => done(), ms);
    ws.addEventListener('open', () => { if (send) ws.send(JSON.stringify(send)); });
    ws.addEventListener('message', (ev) => {
      try { msgs.push(JSON.parse(ev.data)); } catch { return; }
      if (until?.(msgs)) done();
    });
    ws.addEventListener('error', () => done(new Error('erreur WebSocket')));
  });
}

async function testBluesky() {
  const secs = 5;
  const msgs = await wsCollect('wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post', { ms: secs * 1000 });
  const posts = msgs.filter((m) => m.commit?.operation === 'create' && m.commit?.record?.text);
  if (!posts.length) throw new Error('aucun post reçu');
  const en = posts.filter((p) => p.commit.record.langs?.includes('en')).length;
  return `${Math.round(posts.length / secs)} posts/s (dont ${Math.round((en / posts.length) * 100)} % en anglais)`;
}

// ---------- Tokens & marché ----------
async function testPumpPortal() {
  const msgs = await wsCollect('wss://pumpportal.fun/api/data', {
    send: { method: 'subscribeNewToken' },
    ms: 30_000,
    until: (m) => m.filter((x) => x.mint).length >= 3,
  });
  const tokens = msgs.filter((x) => x.mint);
  if (!tokens.length) throw new Error('aucun nouveau token en 30 s');
  shared.token = tokens[0];
  const t = tokens[0];
  return `${tokens.length} nouveaux tokens reçus, ex. $${t.symbol} « ${t.name} » (champs : ${Object.keys(t).join(', ')})`;
}

async function testIpfsMetadata() {
  if (!shared.token?.uri) throw new Error('pas de token PumpPortal à tester');
  // ipfs.io limite vite (429) : on essaie l'URL d'origine puis d'autres passerelles avec le même CID.
  const cid = shared.token.uri.split('/ipfs/')[1];
  const urls = [shared.token.uri, ...(cid ? [`https://gateway.pinata.cloud/ipfs/${cid}`, `https://ipfs.filebase.io/ipfs/${cid}`] : [])];
  let meta, used, lastErr;
  for (const u of urls) {
    try { meta = await getJson(u); used = new URL(u).host; break; } catch (err) { lastErr = err; }
  }
  if (!meta) throw lastErr;
  const links = ['twitter', 'telegram', 'website'].filter((k) => meta[k]);
  return `via ${used} : description ${meta.description ? `« ${meta.description.slice(0, 40)} »` : 'vide'}, liens : ${links.join(', ') || 'aucun'}`;
}

async function testDexScreener() {
  // Profil des derniers tokens puis lecture groupée des paires (jusqu'à 30 adresses par requête).
  const profiles = await getJson('https://api.dexscreener.com/token-profiles/latest/v1');
  const sol = profiles.filter((p) => p.chainId === 'solana').slice(0, 30).map((p) => p.tokenAddress);
  const mints = shared.token ? [shared.token.mint, ...sol].slice(0, 30) : sol;
  const pairs = await getJson(`https://api.dexscreener.com/tokens/v1/solana/${mints.join(',')}`);
  const pump = pairs.filter((p) => p.dexId === 'pumpfun').length;
  const fresh = shared.token && pairs.some((p) => p.baseToken?.address === shared.token.mint);
  const p = pairs[0];
  return `${pairs.length} paires pour ${mints.length} tokens (${pump} encore sur pump.fun) ; token créé à l'instant ${fresh ? 'déjà visible' : 'pas encore indexé'} ; ex. $${p?.baseToken?.symbol} txns 5 min ${p ? p.txns.m5.buys + p.txns.m5.sells : '?'}`;
}

async function testRugCheck() {
  const mint = shared.token?.mint || 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'; // BONK en secours
  const r = await getJson(`https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`);
  return `score ${r.score ?? r.score_normalised ?? '?'}, ${r.risks?.length ?? 0} risques signalés${shared.token ? ' (token créé à l\'instant)' : ' (BONK)'}`;
}

async function rpcLargestAccounts(url) {
  if (!shared.token?.mint) throw new Error('pas de token PumpPortal à tester');
  const mint = shared.token.mint; // token pump.fun récent : peu de holders, comme en usage réel
  const r = await getJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenLargestAccounts', params: [mint] }),
  });
  if (r.error) throw new Error(r.error.message);
  return `${r.result.value.length} plus gros holders renvoyés`;
}

// ---------- Services avec clé ----------
async function testGroq() {
  const { default: Groq } = await import('groq-sdk');
  const client = new Groq({ apiKey: process.env.GROQ_API_KEY });
  const models = (await client.models.list()).data.map((m) => m.id);
  const preferred = [process.env.GROQ_MODEL, 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'openai/gpt-oss-20b'].filter(Boolean);
  const model = preferred.find((m) => models.includes(m)) || models[0];
  const t0 = Date.now();
  const res = await client.chat.completions.create({
    model,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: 'Réponds uniquement en JSON : {"tickers": [3 tickers de memecoin], "meme_score": 0-30}' },
      { role: 'user', content: 'Actu : un hippopotame nommé Biggie s\'échappe d\'un zoo et devient viral.' },
    ],
  });
  const out = JSON.parse(res.choices[0].message.content);
  return `modèle ${model} (${models.length} dispo), JSON en ${Date.now() - t0} ms : ${JSON.stringify(out)}`;
}

async function testMongo() {
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: TIMEOUT });
  try {
    await client.connect();
    const db = client.db(process.env.MONGODB_DB || 'track_meme');
    await db.command({ ping: 1 });
    const col = db.collection('_healthcheck');
    const { insertedId } = await col.insertOne({ at: new Date() });
    await col.deleteOne({ _id: insertedId });
    return `connecté à la base « ${db.databaseName} », écriture/suppression OK`;
  } finally {
    await client.close();
  }
}

async function testTelegram() {
  const base = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}`;
  const me = await getJson(`${base}/getMe`);
  let info = `bot @${me.result.username}`;
  if (!process.env.TELEGRAM_CHAT_ID) {
    const upd = await getJson(`${base}/getUpdates`);
    const chats = [...new Map(upd.result.map((u) => u.message?.chat).filter(Boolean).map((c) => [c.id, c])).values()];
    info += chats.length
      ? ` ; chat id trouvé(s) : ${chats.map((c) => `${c.id} (${c.username || c.title || c.first_name})`).join(', ')} -> mets-le dans TELEGRAM_CHAT_ID`
      : ' ; aucun chat id : envoie un message à ton bot puis relance';
  } else if (SEND_TELEGRAM) {
    await getJson(`${base}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: '✅ track_meme : test de connexion réussi' }),
    });
    info += ' ; message de test envoyé';
  } else {
    info += ' ; chat id présent (ajoute --send-telegram pour envoyer un message test)';
  }
  return info;
}

// ---------- Exécution ----------
console.log(`Test des sources${FREE_ONLY ? ' (gratuites sans clé)' : ''}… (PumpPortal peut prendre jusqu'à 30 s)\n`);

await Promise.all([
  ...RSS_FEEDS.map(([name, url]) => run('Actus RSS', name, () => testRss(url))),
  run('Actus API', 'Hacker News', testHackerNews),
  run('Actus API', 'Bluesky tendances', testBlueskyTrends),
  run('Actus API', 'Reddit (OAuth, optionnel)', testRedditOAuth, { needs: ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET'] }),
  run('Actus API', 'Bluesky Jetstream', testBluesky),
  run('Clés', 'Groq (IA)', testGroq, { needs: ['GROQ_API_KEY'] }),
  run('Clés', 'MongoDB', testMongo, { needs: ['MONGODB_URI'] }),
  run('Clés', 'Telegram', testTelegram, { needs: ['TELEGRAM_BOT_TOKEN'] }),
  // Chaîne dépendante : un token réel de PumpPortal sert ensuite aux autres tests.
  (async () => {
    await run('Tokens', 'PumpPortal (nouveaux tokens)', testPumpPortal);
    await Promise.all([
      run('Tokens', 'Métadonnées IPFS', testIpfsMetadata),
      run('Tokens', 'DexScreener', testDexScreener),
      run('Tokens', 'RugCheck', testRugCheck),
      run('Tokens', 'Solana RPC Helius', () => rpcLargestAccounts(`https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`), { needs: ['HELIUS_API_KEY'] }),
    ]);
  })(),
]);

const order = ['Actus RSS', 'Actus API', 'Tokens', 'Clés'];
const icon = { OK: '✅', FAIL: '❌', SKIP: '⏭️ ' };
for (const g of order) {
  console.log(`\n== ${g} ==`);
  for (const r of results.filter((x) => x.group === g)) {
    console.log(`${icon[r.status]} ${r.name.padEnd(30)} ${String(r.ms).padStart(5)} ms  ${r.info}`);
  }
}
const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\nRésumé : ${count('OK')} OK, ${count('FAIL')} en échec, ${count('SKIP')} ignorés`);
// Des connexions HTTP restent ouvertes en keep-alive : on sort explicitement.
process.exit(count('FAIL') ? 1 : 0);
