// Compte, dans le flux Bluesky en direct (Jetstream), les posts qui mentionnent chaque sujet actif.
// Un post compte pour un sujet s'il contient une de ses « signatures » : un bigramme caractéristique
// (« fort hood ») ou les deux mots les plus caractéristiques du sujet.
import { postTerms } from './text.js';
import { log } from '../lib/logger.js';

const URL = 'wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post';
const WINDOW_MIN = 15;

export class BlueskyBuzz {
  constructor(clusterer, { topStories = 300, minIdf = 3 } = {}) {
    this.clusterer = clusterer;
    this.topStories = topStories;
    this.minIdf = minIdf;
    this.bigramIndex = new Map(); // bigramme -> Set(storyId)
    this.pairs = new Map(); // mot -> [{ other, id }]
    this.counts = new Map(); // storyId -> Map(minute -> n)
    this.stats = { posts: 0, matches: 0 };
    this.stopped = false;
    this.attempt = 0;
  }

  start() {
    this.#connect();
    this.refreshTimer = setInterval(() => this.refreshSignatures(), 60_000);
    this.refreshSignatures();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.refreshTimer);
    clearInterval(this.watchdog);
    this.ws?.close();
  }

  // Recalcule les signatures des sujets les plus prometteurs.
  refreshSignatures() {
    const df = this.clusterer.df;
    const stories = [...this.clusterer.stories.values()]
      .sort((a, b) => (b.scores?.codeTotal ?? 0) - (a.scores?.codeTotal ?? 0))
      .slice(0, this.topStories);
    this.bigramIndex = new Map();
    this.pairs = new Map();
    for (const s of stories) {
      const core = this.clusterer.coreTerms(s).filter((t) => df.idf(t) >= this.minIdf);
      const bis = core.filter((t) => t.includes(' ')).slice(0, 2);
      const unis = core.filter((t) => !t.includes(' ') && t.length >= 4).slice(0, 2);
      for (const b of bis) {
        if (!this.bigramIndex.has(b)) this.bigramIndex.set(b, new Set());
        this.bigramIndex.get(b).add(String(s.id));
      }
      if (unis.length === 2) {
        const [a, b] = unis;
        if (!this.pairs.has(a)) this.pairs.set(a, []);
        this.pairs.get(a).push({ other: b, id: String(s.id) });
      }
    }
  }

  #connect() {
    let ws;
    try { ws = new WebSocket(URL); } catch (err) { this.#retry(`connexion impossible (${err.message})`); return; }
    this.ws = ws;
    this.lastMessageAt = Date.now();
    // Garde-fou : le flux Bluesky envoie des dizaines de messages par seconde. Une minute sans rien
    // (connexion bloquée ou silencieuse) : on abandonne cette socket sans attendre un close qui peut ne pas venir.
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (this.ws !== ws || Date.now() - this.lastMessageAt < 60_000) return;
      this.ws = null;
      try { ws.close(); } catch { /* déjà fermée */ }
      this.#retry('sans message depuis 60 s');
    }, 15_000);
    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      if (this.attempt > 0) log.notice('Bluesky Jetstream reconnecté');
      else log.info('Bluesky Jetstream connecté');
      this.attempt = 0;
    });
    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      this.#onMessage(ev.data);
    });
    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.#retry('déconnecté');
    });
    ws.addEventListener('error', () => {});
  }

  #retry(reason) {
    clearInterval(this.watchdog);
    if (this.stopped) return;
    this.ws = null;
    const delay = Math.min(60_000, 1000 * 2 ** this.attempt++);
    if (this.attempt === 1 || this.attempt % 5 === 0) log.warn(`Bluesky Jetstream ${reason}, reconnexion dans ${Math.round(delay / 1000)} s (tentative ${this.attempt})`);
    setTimeout(() => !this.stopped && this.#connect(), delay);
  }

  #onMessage(data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    const rec = m.commit?.operation === 'create' ? m.commit.record : null;
    if (!rec?.text) return;
    if (rec.langs && !rec.langs.includes('en')) return;
    this.stats.posts++;
    const terms = postTerms(rec.text);
    const hit = new Set();
    for (const t of terms) {
      for (const id of this.bigramIndex.get(t) ?? []) hit.add(id);
      for (const { other, id } of this.pairs.get(t) ?? []) if (terms.has(other)) hit.add(id);
    }
    if (!hit.size) return;
    const minute = Math.floor(Date.now() / 60000);
    for (const id of hit) {
      this.stats.matches++;
      let c = this.counts.get(id);
      if (!c) { c = new Map(); this.counts.set(id, c); }
      c.set(minute, (c.get(minute) ?? 0) + 1);
    }
  }

  // Posts des 15 dernières minutes pour un sujet ; nettoie les vieilles minutes au passage.
  buzz15m(id) {
    const c = this.counts.get(id);
    if (!c) return 0;
    const minNow = Math.floor(Date.now() / 60000);
    let n = 0;
    for (const [m, v] of c) {
      if (m <= minNow - WINDOW_MIN) c.delete(m);
      else n += v;
    }
    if (!c.size) this.counts.delete(id);
    return n;
  }
}
