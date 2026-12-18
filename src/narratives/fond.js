// Narratives de fond (2026-12-07) : des sujets qui restent d'actualité et relancent des vagues pendant des heures ou des jours
// (ex. la peur que l'ordinateur quantique casse Bitcoin : 439 créateurs, présente 60 % des heures, 3 vagues sur 2 jours).
// Les narratives superficielles (une seule vague, un mot générique) ne passent pas.
//
// 1. Registre : chaque narrative concentrée repérée par le radar entre au registre (collection narrative_fond) ; les détections
//    suivantes du même sujet (même sujet, tokens en commun ou même mot principal) l'enrichissent.
// 2. Mesure (toutes les 15 min, sur les fond.lookbackHours dernières heures, dénominateur = TOUS les nouveaux tokens pump.fun) :
//    présence (part des heures où elle fait au moins presenceShare des nouveaux tokens), vagues (passages au-dessus de waveHigh
//    après être redescendue sous waveLow), créateurs différents, part sur 6 h, part sur les 30 dernières minutes.
// 3. 👑 Narrative de fond : présence, vagues, créateurs suffisants ET une actu l'explique. Classement par part sur 6 h ;
//    une autre qui passe devant deux calculs de suite détrône la n°1.
// 4. 🌊 Vague : une narrative de fond dont la part sur 30 min dépasse waveHigh et monte. Le suivi en temps réel de ses nouveaux
//    tokens démarre, et se met en pause quand la vague retombe (sous waveLow, ou sous la moitié de son pic).
import { log } from '../lib/logger.js';
import { radarConfig, descWords, realDescription } from './radar.js';

const F = radarConfig.fond;
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pct = (x) => `${(x * 100).toFixed(1)} %`;
const H = 3600_000;

export class NarrativeFond {
  constructor(db, { radar = null, telegram = null, live = null } = {}) {
    this.col = db.collection('narrative_fond');
    this.tokens = db.collection('tokens');
    this.radar = radar;
    this.telegram = telegram;
    this.live = live;
    this.stats = { runs: 0, alerts: 0, errors: 0 };
    this.last = null;
  }

  static async ensureIndexes(db) {
    await db.collection('narrative_fond').createIndexes([{ key: { status: 1 } }, { key: { expireAt: 1 }, expireAfterSeconds: 0 }]);
  }

  // Appelé par le radar après chaque calcul, avec ses thèmes (résumés et vérifiés par l'IA).
  async update(themes, now = Date.now()) {
    this.stats.runs++;
    const toks = await this.#loadTokens(now);
    await this.observe(themes.filter((t) => t.concentrated && t.explain?.clear !== false), now, toks);
    const entries = await this.measure(now, toks);
    await this.#decide(entries, now);
    this.last = { at: new Date(now), entries };
    return entries;
  }

  // Tous les nouveaux tokens pump.fun des lookbackHours dernières heures, avec leurs mots (nom, ticker, vraie description).
  async #loadTokens(now) {
    const docs = await this.tokens
      .find({ pool: 'pump', createdAt: { $gt: new Date(now - F.lookbackHours * H), $lte: new Date(now) } }, { projection: { mint: 1, name: 1, symbol: 1, creator: 1, createdAt: 1, words: 1, 'metadata.description': 1 } })
      .toArray();
    return docs.map((d) => {
      const desc = realDescription(d.metadata?.description);
      return { mint: d.mint, creator: d.creator ?? d.mint, x: new Date(d.createdAt).getTime(), desc, symbol: d.symbol, name: d.name,
        words: new Set([...(d.words || []), ...(desc ? descWords(desc) : [])]) };
    });
  }

  // Mots principaux d'un thème : présents dans au moins coreShare de ses tokens, hors mots génériques ; on garde les plus
  // répandus sur pump.fun (« quantum » plutôt que « qpanic ») : une narrative de fond est présente en permanence, donc son
  // mot principal ne « monte » plus et le radar ne le choisit pas comme mot du thème.
  #coreWords(t, toks) {
    const mints = new Set(t.mints || []);
    const mine = toks.filter((x) => mints.has(x.mint));
    if (mine.length < 3) return [t.label];
    const freq = new Map();
    for (const x of mine) for (const w of x.words) freq.set(w, (freq.get(w) ?? 0) + 1);
    const generic = new Set(F.genericWords);
    const cands = [...freq].filter(([w, n]) => n / mine.length >= F.coreShare && !generic.has(w) && w.length >= 3).map(([w]) => w);
    if (!cands.length) return [t.label];
    const global = (w) => toks.reduce((a, x) => a + (x.words.has(w) ? 1 : 0), 0);
    return cands.map((w) => [w, global(w)]).sort((a, b) => b[1] - a[1]).slice(0, F.coreMax).map(([w]) => w);
  }

  // 1. Registre : rattache chaque thème concentré à une narrative connue, ou en crée une ; puis fusionne les narratives
  //    qui partagent un mot principal (ex. QPANIC, QRL et QBRO sont toutes « quantum »).
  async observe(themes, now = Date.now(), toks = null) {
    if (!themes.length) return;
    toks ??= await this.#loadTokens(now);
    const known = await this.col.find({ _id: { $nin: ['__seq', '__state'] } }).toArray();
    const at = new Date(now);
    for (const t of themes) {
      const subject = String(t.explain?.subject || t.label).trim();
      const mints = new Set(t.mints || []);
      const core = this.#coreWords(t, toks);
      const e = known.find((k) => {
        if (k.subject.toLowerCase() === subject.toLowerCase()) return true;
        if (k.core.some((w) => core.includes(w))) return true;
        const inter = (k.mints || []).filter((m) => mints.has(m)).length;
        return inter && inter / Math.min(k.mints.length, mints.size) >= radarConfig.mergeMintOverlap;
      });
      const validation = t.validation?.ok && t.validation.via === 'web' ? t.validation : null;
      if (e) {
        const words = { ...e.words };
        for (const w of t.words) words[w] = (words[w] ?? 0) + 1;
        const set = {
          lastSeenAt: at, words, core: [...new Set([...e.core, ...core])].slice(0, 8),
          mints: [...new Set([...(t.mints || []), ...(e.mints || [])])].slice(0, 400),
          expireAt: new Date(now + F.retentionDays * 86_400_000),
          ...(validation ? { validation, validatedAt: at } : {}),
          ...(t.explain?.narrative ? { narrative: t.explain.narrative } : {}),
        };
        await this.col.updateOne({ _id: e._id }, { $set: set, $inc: { observations: 1 } });
        Object.assign(e, set, { observations: (e.observations ?? 0) + 1 });
      } else {
        const { seq } = await this.col.findOneAndUpdate({ _id: '__seq' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
        const doc = {
          _id: `F${seq}`, seq, subject, narrative: t.explain?.narrative ?? null, core, words: Object.fromEntries(t.words.map((w) => [w, 1])),
          mints: (t.mints || []).slice(0, 400), observations: 1, firstSeenAt: at, lastSeenAt: at, status: 'candidate',
          validation, validatedAt: validation ? at : null, wave: { active: false }, expireAt: new Date(now + F.retentionDays * 86_400_000),
        };
        await this.col.insertOne(doc);
        known.push(doc);
      }
    }
    // Fusion : la plus ancienne garde son identifiant ; sujet de celle qui a été vue le plus souvent.
    known.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.firstSeenAt - b.firstSeenAt);
    for (let i = 0; i < known.length; i++) {
      const a = known[i];
      if (!a) continue;
      for (let j = i + 1; j < known.length; j++) {
        const b = known[j];
        if (!b || !a.core.some((w) => b.core.includes(w))) continue;
        const words = { ...a.words };
        for (const [w, n] of Object.entries(b.words)) words[w] = (words[w] ?? 0) + n;
        const set = {
          words, core: [...new Set([...a.core, ...b.core])].slice(0, 8), mints: [...new Set([...a.mints, ...b.mints])].slice(0, 400),
          observations: (a.observations ?? 1) + (b.observations ?? 1),
          subject: (b.observations ?? 1) > (a.observations ?? 1) ? b.subject : a.subject,
          narrative: (b.observations ?? 1) > (a.observations ?? 1) ? b.narrative ?? a.narrative : a.narrative ?? b.narrative,
          lastSeenAt: a.lastSeenAt > b.lastSeenAt ? a.lastSeenAt : b.lastSeenAt,
          ...(!a.validation?.ok && b.validation?.ok ? { validation: b.validation, validatedAt: b.validatedAt } : {}),
          ...(!a.wave?.active && b.wave?.active ? { wave: b.wave } : {}),
          ...(a.status !== 'fond' && b.status === 'fond' ? { status: 'fond', becameFondAt: b.becameFondAt } : {}),
        };
        await this.col.updateOne({ _id: a._id }, { $set: set });
        await this.col.deleteOne({ _id: b._id });
        Object.assign(a, set);
        known[j] = null;
      }
    }
  }

  // 2. Mesure de chaque narrative du registre sur les lookbackHours dernières heures.
  async measure(now = Date.now(), toks = null) {
    // Narratives de fond, et candidates vues sur la période (les autres dorment jusqu'à leur prochaine détection).
    const entries = await this.col.find({ _id: { $nin: ['__seq', '__state'] }, $or: [{ status: 'fond' }, { lastSeenAt: { $gte: new Date(now - F.lookbackHours * H) } }] }).toArray();
    if (!entries.length) return [];
    const since = now - F.lookbackHours * H;
    toks ??= await this.#loadTokens(now);
    const allX = toks.map((t) => t.x).sort((a, b) => a - b);
    const countIn = (xs, a, b) => xs.filter((x) => x > a && x <= b).length;
    for (const e of entries) {
      const m = matcher(e);
      const hits = toks.filter((t) => m(t.words));
      const hx = hits.map((t) => t.x).sort((a, b) => a - b);
      const share = (a, b) => { const tot = countIn(allX, a, b); return tot ? countIn(hx, a, b) / tot : 0; };
      // Présence : heures (complètes, au moins 50 nouveaux tokens) où la narrative fait au moins presenceShare.
      let hours = 0, present = 0;
      for (let b = now; b > since; b -= H) {
        if (countIn(allX, b - H, b) < 50) continue;
        hours++;
        if (share(b - H, b) >= F.presenceShare) present++;
      }
      // Vagues : part sur 1 h, toutes les 30 min, du plus ancien au plus récent.
      let waves = 0, up = false, peak = 0;
      for (let b = since + H; b <= now; b += H / 2) {
        const s = share(b - H, b);
        peak = Math.max(peak, s);
        if (!up && s >= F.waveHigh) { waves++; up = true; } else if (up && s < F.waveLow) up = false;
      }
      e.m = {
        n: hits.length, creators: new Set(hits.map((t) => t.creator)).size, presence: hours ? present / hours : 0, hours, waves, peak,
        share6h: share(now - 6 * H, now), share30: share(now - H / 2, now), prev30: share(now - H, now - H / 2), share1h: share(now - H, now),
      };
      e.recent = hits.filter((t) => t.desc).sort((a, b) => b.x - a.x).slice(0, 40);
      e.qualifies = e.m.presence >= F.minPresence && e.m.waves >= F.minWaves && e.m.creators >= F.minCreators;
    }
    return entries;
  }

  async #decide(entries, now) {
    const at = new Date(now);
    for (const e of entries) {
      // Seule la recherche web de l'IA (lien contrôlé) valide une actu : les validations par nos sources sont retirées.
      if (e.validation && e.validation.via !== 'web') {
        e.validation = null;
        const wasFond = e.status === 'fond';
        if (wasFond) e.status = 'candidate';
        await this.col.updateOne({ _id: e._id }, { $set: { validation: null, validatedAt: null, checkedAt: null, status: e.status } });
        if (wasFond) await this.#send(`↩️ <b>${esc(e.subject)}</b> n'est plus une narrative de fond : son actu venait de nos sources (titre sans rapport). Nouvelle vérification par recherche web de l'IA.${e.wave?.watchId ? ` Suivi ${e.wave.watchId} arrêté.` : ''}`, null, { silent: true });
        e.checkedAt = null;
      }
      // Qualifiée mais sans actu : vérification (nos sources ou recherche web, en cache) avec ses descriptions récentes.
      if (e.qualifies && !e.validation && this.radar?.validate && (!e.checkedAt || now - e.checkedAt.getTime() > radarConfig.newsCheck.cacheHours * H)) {
        const pseudo = pseudoTheme(e);
        await this.radar.validate([pseudo], now).catch((err) => log.warn(`Narratives de fond, actu de « ${e.subject} » : ${err.message}`));
        e.checkedAt = at;
        if (pseudo.validation?.ok) { e.validation = pseudo.validation; e.validatedAt = at; }
        await this.col.updateOne({ _id: e._id }, { $set: { checkedAt: at, lastCheck: pseudo.validation ?? null, ...(e.validation ? { validation: e.validation, validatedAt: at } : {}) } });
      }
      const fond = e.qualifies && Boolean(e.validation?.ok);
      const status = fond ? 'fond' : e.status === 'fond' && e.m.share6h >= F.presenceShare / 2 ? 'fond' : e.m.n ? 'candidate' : 'faded';
      const becameFond = status === 'fond' && e.status !== 'fond';
      e.status = status;
      await this.col.updateOne({ _id: e._id }, { $set: { status, metrics: e.m, measuredAt: at, ...(becameFond ? { becameFondAt: at } : {}) } });
      if (becameFond) {
        e.becameFondAt = at;
        await this.#send(formatFondAlert(e, rankOf(entries, e)), `👑 Narrative de fond : « ${e.subject} »`);
      }
    }

    // 3. Classement et détrônement (deux calculs de suite devant la n°1).
    const fonds = entries.filter((e) => e.status === 'fond').sort((a, b) => b.m.share6h - a.m.share6h);
    const state = (await this.col.findOne({ _id: '__state' })) ?? { _id: '__state' };
    const top = fonds[0];
    if (top && state.leader !== top._id) {
      const old = fonds.find((e) => e._id === state.leader);
      if (!old) {
        await this.col.updateOne({ _id: '__state' }, { $set: { leader: top._id, challenger: null, challengerCount: 0 } }, { upsert: true });
      } else {
        const count = state.challenger === top._id ? (state.challengerCount ?? 0) + 1 : 1;
        if (count >= 2) {
          await this.col.updateOne({ _id: '__state' }, { $set: { leader: top._id, challenger: null, challengerCount: 0 } }, { upsert: true });
          await this.#send(formatDethrone(top, old), `👑 « ${top.subject} » détrône « ${old.subject} »`);
        } else {
          await this.col.updateOne({ _id: '__state' }, { $set: { challenger: top._id, challengerCount: count } }, { upsert: true });
        }
      }
    } else if (top && state.challenger) {
      await this.col.updateOne({ _id: '__state' }, { $set: { challenger: null, challengerCount: 0 } });
    }

    // 4. Vagues des narratives de fond : suivi en temps réel pendant que la vague monte, pause quand elle retombe.
    for (const e of fonds) {
      const w = e.wave ?? { active: false };
      if (!w.active && e.m.share30 >= F.waveHigh && e.m.share30 > e.m.prev30) {
        const watchId = this.live ? await this.live.watch(watchTheme(e), now).catch((err) => { log.warn(`Vague « ${e.subject} » : ${err.message}`); return null; }) : null;
        const wave = { active: true, startedAt: at, peak: e.m.share30, watchId, number: (e.waveCount ?? 0) + 1 };
        await this.col.updateOne({ _id: e._id }, { $set: { wave }, $inc: { waveCount: 1 } });
        e.wave = wave;
        await this.#send(formatWave(e, rankOf(fonds, e), watchId), `🌊 Nouvelle vague : « ${e.subject} »`);
      } else if (w.active) {
        const peak = Math.max(w.peak ?? 0, e.m.share30);
        if (e.m.share30 < F.waveLow || e.m.share30 < peak * F.waveEndRatio) {
          if (w.watchId && this.live) await this.live.stopWatch(w.watchId, 'vague retombée').catch(() => {});
          await this.col.updateOne({ _id: e._id }, { $set: { wave: { active: false, endedAt: at, lastPeak: peak, number: w.number } } });
          e.wave = { active: false };
          await this.#send(formatWaveEnd(e, peak, w), null, { silent: true });
        } else if (peak !== w.peak) {
          await this.col.updateOne({ _id: e._id }, { $set: { 'wave.peak': peak } });
        }
      }
    }
    // Narrative qui n'est plus de fond : vague en cours arrêtée.
    for (const e of entries) {
      if (e.status !== 'fond' && e.wave?.active) {
        if (e.wave.watchId && this.live) await this.live.stopWatch(e.wave.watchId, 'plus une narrative de fond').catch(() => {});
        await this.col.updateOne({ _id: e._id }, { $set: { wave: { active: false, endedAt: at } } });
      }
    }
  }

  async #send(html, notice, opts = {}) {
    if (F.alerts === false) { if (notice) log.info(`${notice} (alerte coupée)`); return; }
    if (!this.telegram) return;
    try {
      await this.telegram.sendMessage(html, opts);
      this.stats.alerts++;
      if (notice) log.notice(notice);
    } catch (err) {
      log.warn(`Narratives de fond : envoi en échec (${err.message})`);
    }
  }

  // Liste pour /fond : narratives de fond puis meilleures candidates (mesure fraîche).
  async snapshot(now = Date.now()) {
    const entries = await this.measure(now);
    return entries.filter((e) => e.m.n).sort((a, b) => Number(b.status === 'fond') - Number(a.status === 'fond') || b.m.presence - a.m.presence);
  }
}

// Un token fait partie de la narrative s'il contient un de ses mots principaux, ou au moins 2 de ses mots fréquents.
export function matcher(e) {
  const generic = new Set(F.genericWords);
  const core = new Set(e.core.filter((w) => !generic.has(w)));
  const top = new Set(Object.entries(e.words).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([w]) => w));
  return (ws) => {
    let n = 0;
    for (const w of ws) {
      if (core.has(w)) return true;
      if (top.has(w) && ++n >= 2) return true;
    }
    return false;
  };
}

function rankOf(list, e) {
  const fonds = list.filter((x) => x.status === 'fond').sort((a, b) => b.m.share6h - a.m.share6h);
  const i = fonds.findIndex((x) => x._id === e._id);
  return i < 0 ? null : i + 1;
}

// Thème minimal pour la vérification d'actu du radar (descriptions récentes, textes pour contrôler le lien).
function pseudoTheme(e) {
  const byDesc = new Map();
  for (const t of e.recent) {
    const k = t.desc.toLowerCase();
    const x = byDesc.get(k);
    if (x) x.count++;
    else byDesc.set(k, { symbol: t.symbol, name: t.name, desc: t.desc, count: 1 });
  }
  return {
    label: e.core[0], words: Object.keys(e.words), explain: { subject: e.subject, narrative: e.narrative }, news: [],
    recentCreators: e.m.creators, sample: [...byDesc.values()].sort((a, b) => b.count - a.count).slice(0, 8),
    texts: e.recent.map((t) => `${t.name ?? ''} ${t.symbol ?? ''} ${t.desc ?? ''}`.toLowerCase()),
  };
}

// Pour le suivi en temps réel : mots principaux (un seul suffit) et mots fréquents (2 nécessaires).
function watchTheme(e) {
  const top = Object.entries(e.words).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([w]) => w);
  return { nid: e._id, label: e.core[0], explain: { subject: e.subject }, words: top, core: e.core };
}

const metricsLine = (e) => `📈 présente ${Math.round(e.m.presence * 100)} % des heures sur ${F.lookbackHours} h · ${e.m.waves} vague(s) · ${e.m.creators} créateurs · ${e.m.n} tokens`;
const shareLine = (e) => `📊 part des nouveaux tokens : ${pct(e.m.share6h)} sur 6 h · ${pct(e.m.share1h)} sur 1 h · ${pct(e.m.share30)} sur 30 min (avant : ${pct(e.m.prev30)})`;
const newsLine = (e) => {
  const v = e.validation;
  if (!v?.ok) return '❌ aucune actu confirmée';
  return `📰 ${v.via === 'sources' ? 'nos actus' : 'recherche web'} : ${esc(v.event)}${v.date ? ` (${esc(v.date)})` : ''}${v.source ? ` · ${esc(v.source)}` : ''}`;
};

export function formatFondAlert(e, rank) {
  return [
    `👑 <b>Narrative de fond : ${esc(e.subject)}</b>${rank ? ` · n°${rank}` : ''}`,
    'Elle reste d\'actualité et relance des vagues : on surveille ses prochaines vagues et ses futurs leaders.',
    e.narrative ? `🧠 <i>${esc(e.narrative)}</i>` : '',
    metricsLine(e),
    shareLine(e),
    newsLine(e),
    `🔑 mots : ${esc(e.core.join(', '))}`,
    'Liste : /fond',
  ].filter(Boolean).join('\n');
}

export function formatDethrone(top, old) {
  return [
    `👑 <b>${esc(top.subject)}</b> détrône <b>${esc(old.subject)}</b>`,
    `Part des nouveaux tokens sur 6 h : ${pct(top.m.share6h)} contre ${pct(old.m.share6h)}.`,
    metricsLine(top),
    newsLine(top),
    'Liste : /fond',
  ].join('\n');
}

export function formatWave(e, rank, watchId) {
  const ex = e.recent.slice(0, 3).map((t) => `• <b>$${esc(t.symbol)}</b> ${esc(t.name).slice(0, 30)} · <code>${esc(t.mint)}</code>`);
  return [
    `🌊 <b>Nouvelle vague : ${esc(e.subject)}</b>${rank ? ` (narrative de fond n°${rank})` : ''}${e.wave?.number ? ` · vague n°${e.wave.number} suivie` : ''}`,
    `${pct(e.m.share30)} des nouveaux tokens sur 30 min (avant : ${pct(e.m.prev30)}), elle monte.`,
    'Les gros gagnants du quantique sont nés pendant une vague qui monte ; presque rien ne marche quand elle retombe.',
    metricsLine(e),
    newsLine(e),
    ...(ex.length ? ['🆕 Derniers tokens :', ...ex] : []),
    watchId ? `📡 Suivi en temps réel <b>${watchId}</b> : chaque nouveau token arrive ici tant que la vague monte · /stop_${watchId}` : '',
  ].filter(Boolean).join('\n');
}

export function formatWaveEnd(e, peak, w) {
  return `⏸️ Vague retombée : <b>${esc(e.subject)}</b> (pic ${pct(peak)}, maintenant ${pct(e.m.share30)} sur 30 min)${w.watchId ? ` · suivi ${w.watchId} en pause jusqu'à la prochaine vague` : ''}`;
}

export function formatFond(entries) {
  if (!entries.length) return '👑 Aucune narrative au registre pour l\'instant. Une narrative y entre quand le radar la voit concentrée.';
  const fonds = entries.filter((e) => e.status === 'fond');
  const cands = entries.filter((e) => e.status !== 'fond').slice(0, 5);
  const line = (e, i) => [
    `${e.status === 'fond' ? `👑 n°${i + 1}` : '🌱'} <b>${esc(e.subject)}</b>${e.wave?.active ? ' · 🌊 vague en cours' : ''}`,
    `   ${Math.round(e.m.presence * 100)} % des heures · ${e.m.waves} vague(s) · ${e.m.creators} créateurs · 6 h : ${pct(e.m.share6h)} · 30 min : ${pct(e.m.share30)}${e.m.share30 > e.m.prev30 ? ' 🔼' : ' 🔽'}`,
    e.status !== 'fond' ? `   manque : ${missing(e).join(', ') || 'rien'}` : '',
  ].filter(Boolean).join('\n');
  return [
    `👑 <b>Narratives de fond</b> (sur ${F.lookbackHours} h : au moins ${Math.round(F.minPresence * 100)} % des heures au-dessus de ${pct(F.presenceShare)}, ${F.minWaves} vagues, ${F.minCreators} créateurs, une actu)`,
    ...(fonds.length ? fonds.map(line) : ['Aucune pour l\'instant.']),
    ...(cands.length ? ['', '<b>Candidates</b>', ...cands.map(line)] : []),
  ].join('\n');
}

function missing(e) {
  const out = [];
  if (e.m.presence < F.minPresence) out.push(`présence ${Math.round(e.m.presence * 100)} %/${Math.round(F.minPresence * 100)} %`);
  if (e.m.waves < F.minWaves) out.push(`vagues ${e.m.waves}/${F.minWaves}`);
  if (e.m.creators < F.minCreators) out.push(`créateurs ${e.m.creators}/${F.minCreators}`);
  if (!e.validation?.ok) out.push('actu');
  return out;
}
