// Récupération des actus par type de source. Chaque fetcher renvoie une liste d'« articles bruts » :
// { key, title, url, summary, publishedAt, extraText, signals }
//   key       : identifiant stable dans la source (pour le dédoublonnage)
//   extraText : texte supplémentaire utile au regroupement (titres liés, description de tendance…)
//   signals   : mesures de viralité propres à la source (trafic Google Trends, posts Bluesky, score HN…)
import Parser from 'rss-parser';

const TIMEOUT = 15_000;
const UA = 'track-meme/0.1 (+news collector)';

const rss = new Parser({
  timeout: TIMEOUT,
  headers: { 'User-Agent': UA },
  customFields: {
    item: [
      ['ht:approx_traffic', 'approxTraffic'],
      ['ht:news_item', 'newsItems', { keepArray: true }],
    ],
  },
});

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const toDate = (v) => {
  const d = v ? new Date(v) : null;
  return d && Number.isFinite(d.getTime()) ? d : null;
};

const stripHtml = (s) => String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

// « 1000+ », « 20K+ », « 2M+ » -> nombre
export function parseTraffic(s) {
  const m = String(s ?? '').replace(/,/g, '').match(/([\d.]+)\s*([KM])?/i);
  if (!m) return null;
  const mult = { K: 1e3, M: 1e6 }[m[2]?.toUpperCase()] ?? 1;
  return Math.round(parseFloat(m[1]) * mult);
}

const first = (v) => (Array.isArray(v) ? v[0] : v);

async function fetchGoogleTrends(src) {
  const feed = await rss.parseURL(src.url);
  return (feed.items || []).map((it) => {
    const news = (it.newsItems || []).map((n) => ({
      title: stripHtml(first(n['ht:news_item_title'])),
      url: first(n['ht:news_item_url']),
      source: first(n['ht:news_item_source']),
    }));
    return {
      key: `${it.title}|${it.pubDate}`,
      title: it.title,
      url: news[0]?.url || it.link,
      summary: news.map((n) => n.title).filter(Boolean).join(' | '),
      publishedAt: toDate(it.isoDate || it.pubDate),
      extraText: news.map((n) => n.title).join(' '),
      signals: { googleTrendsTraffic: parseTraffic(it.approxTraffic) },
    };
  });
}

async function fetchGoogleNews(src) {
  const feed = await rss.parseURL(src.url);
  return (feed.items || []).map((it) => {
    // La description liste les articles d'autres médias sur le même sujet : leur nombre est un signal.
    const related = [...String(it.content || '').matchAll(/<a [^>]*>(.*?)<\/a>/g)].map((m) => stripHtml(m[1]));
    const title = String(it.title || '').replace(/\s+-\s+[^-]+$/, ''); // retire « - Nom du média »
    return {
      key: it.guid || it.link,
      title,
      url: it.link,
      summary: related.slice(1, 4).join(' | '),
      publishedAt: toDate(it.isoDate || it.pubDate),
      extraText: related.join(' '),
      signals: { googleNewsRelated: related.length },
    };
  });
}

async function fetchRss(src) {
  const feed = await rss.parseURL(src.url);
  return (feed.items || []).map((it) => ({
    key: it.guid || it.link || it.title,
    title: stripHtml(it.title),
    url: it.link,
    summary: stripHtml(it.contentSnippet || it.summary || it.content).slice(0, 400),
    publishedAt: toDate(it.isoDate || it.pubDate),
    extraText: '',
    signals: {},
  }));
}

async function fetchHackerNews(src) {
  const ids = (await getJson(src.url)).slice(0, src.maxItems ?? 30);
  const items = await Promise.all(ids.map((id) => getJson(`https://hacker-news.firebaseio.com/v0/item/${id}.json`).catch(() => null)));
  return items.filter((it) => it?.title).map((it) => ({
    key: String(it.id),
    title: it.title,
    url: it.url || `https://news.ycombinator.com/item?id=${it.id}`,
    summary: '',
    publishedAt: toDate(it.time * 1000),
    extraText: '',
    signals: { hnScore: it.score ?? 0, hnComments: it.descendants ?? 0 },
  }));
}

async function fetchBlueskyTrends(src) {
  const data = await getJson(src.url);
  return (data.trends || []).map((t) => ({
    key: t.topic,
    title: t.displayName,
    url: t.link ? `https://bsky.app${t.link}` : null,
    summary: t.description || '',
    publishedAt: toDate(t.startedAt),
    extraText: t.description || '',
    signals: { bskyTrendPosts: t.postCount ?? 0, bskyTrendStatus: t.status ?? null, category: t.category ?? null },
  }));
}

export const FETCHERS = {
  google_trends: fetchGoogleTrends,
  google_news: fetchGoogleNews,
  rss: fetchRss,
  hackernews: fetchHackerNews,
  bluesky_trends: fetchBlueskyTrends,
};
