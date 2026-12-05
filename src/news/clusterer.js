// Regroupe les articles par sujet (« story ») par recouvrement pondéré de termes.
// Les sujets actifs (vus dans les dernières `activeHours`) sont gardés en mémoire avec un index inversé.
import { scoringConfig } from './scoring.js';

const cfg = scoringConfig.clustering;

export class Clusterer {
  constructor(docFreq) {
    this.df = docFreq;
    this.stories = new Map(); // String(id) -> story en mémoire
    this.index = new Map(); // terme -> Set(id)
  }

  // story : { id, title, terms: Map(terme -> nb d'articles), articleCount, lastSeenAt, ... }
  addStory(story) {
    const key = String(story.id);
    this.stories.set(key, story);
    for (const t of story.terms.keys()) this.#indexTerm(t, key);
  }

  #indexTerm(t, id) {
    let set = this.index.get(t);
    if (!set) { set = new Set(); this.index.set(t, set); }
    set.add(id);
  }

  // Termes représentatifs : présents dans au moins `coreTermRatio` des articles du sujet.
  coreTerms(story) {
    const min = Math.max(1, Math.ceil(story.articleCount * cfg.coreTermRatio));
    return [...story.terms.entries()]
      .filter(([, n]) => n >= min)
      .map(([t, n]) => [t, this.df.idf(t) * Math.log2(1 + n)])
      .sort((a, b) => b[1] - a[1])
      .slice(0, cfg.maxCoreTerms)
      .map(([t]) => t);
  }

  // Meilleur sujet pour ces termes, ou null. Renvoie aussi le détail pour le débogage.
  // titleTerms : termes du seul titre de l'article. Au moins un terme commun doit venir du titre
  // de l'article ET des titres du sujet : sans ça, deux articles sans rapport pouvaient être réunis
  // via des mots de leurs résumés ou des articles liés.
  match(terms, titleTerms = terms) {
    const articleTitle = new Set(titleTerms);
    const candidates = new Set();
    for (const t of terms) for (const id of this.index.get(t) ?? []) candidates.add(id);

    const articleIdf = terms.reduce((s, t) => s + this.df.idf(t), 0);
    let best = null;
    for (const id of candidates) {
      const story = this.stories.get(id);
      const core = this.coreTerms(story);
      const coreSet = new Set(core);
      const shared = terms.filter((t) => coreSet.has(t));
      if (!shared.length) continue;
      const hasBigram = shared.some((t) => t.includes(' '));
      if (shared.length < cfg.minSharedTerms && !hasBigram) continue;
      if (!shared.some((t) => articleTitle.has(t))) continue;
      if (story.titleTerms?.size && !shared.some((t) => story.titleTerms.has(t))) continue;
      const sharedIdf = shared.reduce((s, t) => s + this.df.idf(t), 0);
      const coreIdf = core.reduce((s, t) => s + this.df.idf(t), 0);
      const score = sharedIdf / Math.max(1e-9, Math.min(articleIdf, coreIdf));
      if (score >= cfg.minScore && (!best || score > best.score)) best = { story, score, shared };
    }
    return best;
  }

  attach(story, terms, titleTerms = []) {
    story.titleTerms ??= new Set();
    for (const t of titleTerms) story.titleTerms.add(t);
    for (const t of terms) {
      story.terms.set(t, (story.terms.get(t) ?? 0) + 1);
      this.#indexTerm(t, String(story.id));
    }
    story.articleCount++;
  }

  // Retire un sujet de la mémoire (fusionné dans un autre).
  remove(story) {
    const key = String(story.id);
    for (const t of story.terms.keys()) {
      const set = this.index.get(t);
      set?.delete(key);
      if (set && !set.size) this.index.delete(t);
    }
    this.stories.delete(key);
  }

  // Retire les sujets inactifs de la mémoire (ils restent en base).
  prune(now = Date.now()) {
    const limit = now - cfg.activeHours * 3600_000;
    for (const [id, story] of this.stories) {
      if (new Date(story.lastSeenAt).getTime() >= limit) continue;
      for (const t of story.terms.keys()) {
        const set = this.index.get(t);
        set?.delete(id);
        if (set && !set.size) this.index.delete(t);
      }
      this.stories.delete(id);
    }
  }
}
