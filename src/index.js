// Point d'entrée.
//   npm start             -> tokens + actus, enregistrés dans MongoDB (Railway)
//   npm run tokens        -> seulement la collecte des tokens pump.fun (étape 1)
//   npm run news          -> seulement la collecte des actus (étape 2)
//   npm run collect:dry / npm run news:dry -> sans base, affichage console
// Options : --dry-run, --only=tokens|news, --no-buzz (désactive le comptage Bluesky en direct),
//           --no-ai (désactive l'analyse Groq de l'étape 3), --no-match (désactive le matching de l'étape 4),
//           --no-telegram (alertes enregistrées mais pas envoyées),
//           --verbose (affiche tous les logs : stats chaque minute, sujets, tokens liés ; sinon problèmes seulement),
//           --no-study (désactive l'étude de tous les nouveaux tokens),
//           --no-narratives (désactive le radar de narratives),
//           --no-operators (désactive l'observation des usines à tokens Meteora),
//           --no-paper (désactive le paper trading sur les usines suivies),
//           --no-live (empêche tout achat et toute vente réels),
//           --no-pump (désactive le trading pump.fun des créateurs suivis),
//           --no-web (désactive l'interface web du paper trading)
import { config } from './config.js';
import { log } from './lib/logger.js';
import { connectMongo, closeMongo } from './db/mongo.js';
import { ensureIndexes } from './db/indexes.js';
import { MongoTokenStore, DryRunStore } from './db/token-store.js';
import { MongoNewsStore, DryRunNewsStore } from './db/news-store.js';
import { TokenCollector } from './collectors/token-collector.js';
import { NewsCollector } from './news/news-collector.js';
import { GroqClient, MongoUsageStore } from './ai/groq.js';
import { StoryAnalyzer } from './ai/story-analyzer.js';
import { scoringConfig } from './news/scoring.js';
import { MongoMatchingStore } from './db/matching-store.js';
import { Matcher } from './matching/matcher.js';
import { MarketData } from './matching/market.js';
import { SafetyChecker } from './matching/safety.js';
import { CandidateVerifier } from './matching/verifier.js';
import { matchingConfig } from './matching/token-search.js';
import { TelegramClient } from './telegram/client.js';
import { onHeliusQuota } from './lib/helius-quota.js';
import { AlertNotifier } from './telegram/notifier.js';
import { TelegramCommands } from './telegram/commands.js';
import { OutcomeTracker } from './tracking/tracker.js';
import { TokenStudy, studyConfig } from './study/token-study.js';
import { CreatorWatch } from './study/creator-watch.js';
import { NarrativeRadar, radarConfig } from './narratives/radar.js';
import { NarrativeLive } from './narratives/live.js';
import { NarrativeFond } from './narratives/fond.js';
import { OperatorWatch, operatorsConfig } from './operators/watch.js';
import { PaperTrader, tradingConfig } from './operators/paper.js';
import { LiveTrader } from './trading/live.js';
import { PumpTrader } from './trading/pump-trader.js';
import { WebServer } from './web/server.js';

const DRY = process.argv.includes('--dry-run');
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.split('=')[1];
const RUN_TOKENS = !ONLY || ONLY === 'tokens';
const RUN_NEWS = !ONLY || ONLY === 'news';
// Logs : problèmes seulement par défaut (LOG_LEVEL=info pour tout voir). Le mode dry-run sert à regarder : il montre tout.
if (process.argv.includes('--verbose') || (DRY && !process.env.LOG_LEVEL)) process.env.LOG_LEVEL = 'info';

let db;
if (DRY) {
  log.info('Mode dry-run : rien n\'est enregistré');
} else {
  db = await connectMongo();
  await ensureIndexes(db);
  await MongoNewsStore.ensureIndexes(db);
  await MongoMatchingStore.ensureIndexes(db);
  await OutcomeTracker.ensureIndexes(db);
  await TokenStudy.ensureIndexes(db);
  await CreatorWatch.ensureIndexes(db);
  await PumpTrader.ensureIndexes(db);
  await NarrativeRadar.ensureIndexes(db);
  await NarrativeLive.ensureIndexes(db);
  await NarrativeFond.ensureIndexes(db);
  await OperatorWatch.ensureIndexes(db);
  await PaperTrader.ensureIndexes(db);
  await LiveTrader.ensureIndexes(db);
}

const startedAt = Date.now();
const uptime = () => `${Math.round((Date.now() - startedAt) / 60000)} min`;
const timers = [];
let tokens;
let news;
let analyzer;
let matcher;
let notifier;
let tracker;
let commands;
let study;
let creatorWatch;
let pump;
let radar;
let live;
let fond;
let operators;
let paper;
let real;
let telegram = null;

// Usines à tokens (Meteora DBC) : alertes et suivi des cycles, Telegram branché plus bas s'il est configuré.
if (!DRY && operatorsConfig.enabled && !process.argv.includes('--no-operators')) operators = new OperatorWatch(db);
// Paper trading sur les usines suivies (positions simulées, sans argent).
if (operators && tradingConfig.paper?.enabled && !process.argv.includes('--no-paper')) { paper = new PaperTrader(db, operators); operators.paper = paper; }
// Trading réel (règle silence) : inactif sans SOLANA_PRIVATE_KEY et sans /reel_on.
if (operators && tradingConfig.live?.enabled && !process.argv.includes('--no-live')) { real = new LiveTrader(db, operators); operators.live = real; }

if (RUN_TOKENS) {
  tokens = new TokenCollector(DRY ? new DryRunStore() : new MongoTokenStore(db));
  await tokens.start();
  let last = { ...tokens.stats };
  timers.push(setInterval(() => {
    const s = tokens.stats;
    const m = tokens.metadata.stats;
    const perMin = Math.round(((s.inserted - last.inserted) * 60_000) / config.statsIntervalMs);
    last = { ...s };
    log.info(
      `[tokens] ${perMin}/min (~${perMin * 1440}/jour) | total ${s.inserted}, doublons ${s.duplicates}, erreurs ${s.errors}, trous ${s.gaps}` +
      ` | métadonnées ok ${m.ok}, échec ${m.failed}, nouvelles tentatives ${m.retries}, en file ${tokens.metadata.pending} | ${uptime()}` +
      (study ? ` | étude : inscrits ${study.stats.enrolled}, relevés ${study.stats.checks}, holders ${study.stats.holderChecks}, erreurs ${study.stats.errors}` : ''),
    );
  }, config.statsIntervalMs));

  // Étude de tous les nouveaux tokens (×2 à ×1000, caractéristiques) : npm run study.
  if (!DRY && studyConfig.enabled && !process.argv.includes('--no-study')) {
    study = new TokenStudy(db, new MarketData());
    tokens.on('inserted', (doc) => study.enroll(doc));
    study.start();
  }

  // Suivi seconde par seconde des tokens de créateurs choisis (observation, aucun achat).
  if (!DRY && studyConfig.creatorWatch?.enabled && studyConfig.creatorWatch.creators?.length && !process.argv.includes('--no-creator-watch')) {
    creatorWatch = new CreatorWatch(db, tokens.stream, studyConfig.creatorWatch);
    tokens.stream.on('token', (msg) => creatorWatch.onToken(msg));
    tokens.stream.on('trade', (msg) => creatorWatch.onTrade(msg));
    creatorWatch.start();
  }

  // Trading pump.fun des mêmes créateurs (papier toujours, réel après /pump_on), alertes Telegram branchées plus bas.
  if (!DRY && tradingConfig.pump?.enabled && !process.argv.includes('--no-pump')) {
    pump = new PumpTrader(db, tokens.stream, { config: tradingConfig.pump, rpcUrl: process.env.HELIUS_API_KEY ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}` : null, secret: process.argv.includes('--no-live') ? null : process.env.SOLANA_PRIVATE_KEY });
    tokens.stream.on('token', (msg) => pump.onToken(msg));
    tokens.stream.on('trade', (msg) => pump.onTrade(msg));
  }

  // Radar de narratives : thèmes qui accélèrent dans les noms des nouveaux tokens. Alertes branchées sur Telegram plus bas.
  if (!DRY && radarConfig.enabled && !process.argv.includes('--no-narratives')) {
    // Résumé IA des narratives : modèle à part (config/narratives.json, aiModel), donc quota Groq séparé de l'analyse des actus.
    const groq = process.env.GROQ_API_KEY && !process.argv.includes('--no-ai') ? [radarConfig.aiModel, radarConfig.aiFallbackModel].filter(Boolean).map((model) => new GroqClient({ model })) : [];
    radar = new NarrativeRadar(db, { groq });
    // Narratives de fond : mesurées après chaque calcul du radar (alertes 👑 et 🌊 une fois Telegram branché).
    if (radarConfig.fond?.enabled) radar.fond = fond = new NarrativeFond(db, { radar });
    radar.start();
  }
}

if (RUN_NEWS) {
  news = new NewsCollector(DRY ? new DryRunNewsStore() : new MongoNewsStore(db), { buzz: !process.argv.includes('--no-buzz') });
  await news.start();

  if (process.argv.includes('--no-ai')) {
    log.info('Analyse IA désactivée (--no-ai)');
  } else if (scoringConfig.ai.enabled === false) {
    log.notice('Analyse IA des actus en pause (config/scoring.json, ai.enabled) : collecte des actus active, pas d\'alerte de matching');
  } else if (!process.env.GROQ_API_KEY) {
    log.warn("GROQ_API_KEY absent : pas d'analyse IA");
  } else {
    const usageStore = DRY ? null : new MongoUsageStore(db);
    analyzer = new StoryAnalyzer(news, new GroqClient({ usageStore }), { usageStore });
    analyzer.start();
    log.info(`Analyse IA active (modèle ${analyzer.groq.model})`);
  }
  timers.push(setInterval(() => {
    const s = news.stats;
    const b = news.buzz?.stats;
    const failing = [...news.sourceStats].filter(([, v]) => v.lastError).map(([k]) => k);
    log.info(
      `[actus] articles ${s.newArticles} (trop vieux ignorés ${s.tooOld}) | sujets créés ${s.newStories}, rattachements ${s.attached}, actifs ${news.clusterer.stories.size}` +
      (b ? ` | Bluesky ${b.posts} posts lus, ${b.matches} mentions` : '') +
      (failing.length ? ` | sources en échec : ${failing.join(', ')}` : '') + ` | ${uptime()}`,
    );
    if (analyzer) {
      const a = analyzer.stats;
      log.info(`[ia] requêtes ${a.requests}, sujets analysés ${a.analyzed}, doublons fusionnés ${a.duplicates}, chauds ${a.hot}, erreurs ${a.errors}, tokens ${a.tokens} | en attente ${analyzer.candidates().length}`);
    }
    for (const st of news.top(3)) {
      const sc = st.scores;
      const score = sc.total !== undefined ? `${sc.total}/100${sc.hot ? ' 🔥' : ''}` : `${sc.codeTotal}/45 (sans IA)`;
      const tickers = st.ai?.tickers?.length ? `  [${st.ai.tickers.slice(0, 4).join(', ')}]` : '';
      log.info(`   ${score}  « ${st.title.slice(0, 70)} »  (${st.sources.size} sources, ${st.articleCount} articles)${tickers}`);
    }
  }, config.statsIntervalMs));
}

// Étape 4 : matching actu -> tokens. Besoin des tokens, des actus et de la base.
if (RUN_TOKENS && RUN_NEWS && !DRY && !process.argv.includes('--no-match')) {
  const tokensCol = db.collection('tokens');
  const usageStore = analyzer?.usageStore ?? null;
  matcher = new Matcher({
    news,
    tokens,
    tokensCol,
    store: new MongoMatchingStore(db),
    market: new MarketData(),
    safety: new SafetyChecker({ tokensCol }),
    verifier: analyzer ? new CandidateVerifier(analyzer.groq, { usageStore }) : null,
  });
  if (analyzer) analyzer.onHot = (story) => matcher.refreshSoon(story);

  // Étape 5 : envoi des alertes sur Telegram.
  if (process.argv.includes('--no-telegram')) {
    log.info('Envoi Telegram désactivé (--no-telegram) : les alertes restent en attente dans la collection alerts');
  } else if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
    log.warn('TELEGRAM_BOT_TOKEN ou TELEGRAM_CHAT_ID absent : alertes non envoyées');
  } else {
    telegram = new TelegramClient();
    notifier = new AlertNotifier(db, telegram);
    matcher.onAlert = () => notifier.flush();
    await notifier.start();
    if (radar) {
      radar.telegram = telegram;
      // Suivi en temps réel des narratives alertées : nouveaux tokens envoyés dès leur description reçue.
      // Coupé par live.enabled = false (2026-12-18) : aucun suivi lancé, aucun token envoyé.
      if (radarConfig.live?.enabled !== false) {
        live = new NarrativeLive(db, telegram);
        tokens.on('inserted', (doc) => live.onInserted(doc));
        tokens.on('described', (e) => live.onDescribed(e));
        await live.start();
        radar.live = live;
      }
      if (fond) { fond.telegram = telegram; fond.live = live ?? null; }
    }
    if (operators) operators.telegram = telegram;
    if (paper) paper.telegram = telegram;
    if (real) real.telegram = telegram;
    if (pump) pump.telegram = telegram;
    onHeliusQuota((html) => telegram.sendMessage(html));
    commands = new TelegramCommands(db, telegram, { radar, live, fond, operators, paper, real, pump });
    await commands.start();
    log.info('Alertes et commandes Telegram actives (/recap, /narratives, /fond, /operateur, /help)');
  }

  // Étape 6 : suivi des résultats (alertes et témoins), messages de suivi en réponse aux alertes.
  tracker = new OutcomeTracker(db, matcher.market, { telegram });
  matcher.tracker = tracker;
  tracker.start();
  matcher.start();
  log.info(`Matching actif (sujets analysés >= ${matchingConfig.watch.minTotal}/100, rafraîchis toutes les ${matchingConfig.watch.refreshSec} s)`);
  timers.push(setInterval(() => {
    const m = matcher.stats;
    log.info(
      `[matching] sujets surveillés ${matcher.watched().length}, évaluations ${m.evaluations}, candidats ${m.candidates}, nouveaux tokens liés ${m.newTokenHits}, alertes ${m.alerts}, erreurs ${m.errors}` +
      ` | DexScreener ${matcher.market.stats.requests} req., sécurité ${matcher.safety.stats.checks}, vérif. IA ${matcher.verifier?.stats.requests ?? 0}` +
      (notifier ? ` | Telegram envoyées ${notifier.stats.sent}, échecs ${notifier.stats.failed}, expirées ${notifier.stats.expired}` : '') +
      ` | suivis ${tracker.stats.tracked}, messages de suivi ${tracker.stats.followUps}`,
    );
    for (const { story, r } of matcher.top(3)) {
      const activity = r.market ? `${r.market.buys5m} achats 5 min` : 'pas sur DexScreener';
      const why = r.eliminated.length ? ` (${r.eliminated[0]})` : '';
      log.info(`   ${r.final}/100 ${r.eliminated.length ? '✗' : '✓'} $${r.token.symbol} « ${r.token.name.slice(0, 30)} » ${activity} <- « ${story.title.slice(0, 50)} »${why}`);
    }
  }, config.statsIntervalMs));
}

await operators?.start();
await paper?.start();
await real?.start();
await pump?.start();
// Interface web du paper trading (WEB_PASSWORD requis).
const web = paper && !process.argv.includes('--no-web') ? new WebServer({ paper, real, pump }) : null;
if (web && !web.start()) web.server = null;

{
  const parts = [tokens && 'tokens', news && 'actus', analyzer && 'IA', matcher && 'matching', notifier && 'Telegram', tracker && 'suivi des résultats', study && 'étude de tous les tokens', creatorWatch && 'suivi des créateurs', pump && `trading pump.fun${pump.on ? ' (RÉEL)' : ' (papier)'}`, radar && 'radar de narratives', fond && 'narratives de fond', live && 'suivi en temps réel des narratives', operators && 'usines à tokens Meteora', paper && 'paper trading', real?.on && 'trading RÉEL'].filter(Boolean);
  log.notice(`track_meme démarré : ${parts.join(', ')}.` + (log.verbose ? '' : ' Seuls les problèmes et les alertes s\'affichent (--verbose ou LOG_LEVEL=info pour tout voir).'));
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info(`${signal} reçu, arrêt…`);
  for (const t of timers) clearInterval(t);
  tokens?.stop();
  news?.stop();
  analyzer?.stop();
  matcher?.stop();
  notifier?.stop();
  tracker?.stop();
  commands?.stop();
  study?.stop();
  await creatorWatch?.stop().catch(() => {});
  await pump?.stop().catch(() => {});
  radar?.stop();
  live?.stop();
  operators?.stop();
  paper?.stop();
  real?.stop();
  web?.stop();
  // Laisse quelques secondes aux écritures en cours.
  await new Promise((r) => setTimeout(r, 2000));
  if (!DRY) await closeMongo();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
