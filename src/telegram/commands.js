// Commandes Telegram reçues par le bot (attente longue getUpdates, pas de webhook).
//   /recap [heures]  -> matchs suivis (alertes et témoins) des dernières heures (24 par défaut), avec l'adresse de chaque token
//   /help            -> aide
// Seul le chat TELEGRAM_CHAT_ID est servi : les messages des autres chats sont ignorés.
import { log } from '../lib/logger.js';
import { multiple } from '../tracking/tracker.js';
import { formatTheme } from '../narratives/radar.js';
import { formatWatches } from '../narratives/live.js';
import { formatFond } from '../narratives/fond.js';
import { formatOperators, formatFactories, formatFollowed } from '../operators/watch.js';
import { formatPaper } from '../operators/paper.js';
import { formatLive } from '../trading/live.js';
import { formatPump } from '../trading/pump-trader.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_MSG = 3800; // limite Telegram : 4096 caractères par message
const MAX_ITEMS = 40;

const usd = (x) => (x == null ? '?' : x >= 1e6 ? `${(x / 1e6).toFixed(2)} M$` : x >= 1e3 ? `${(x / 1e3).toFixed(1)} k$` : `${Math.round(x)} $`);
const fx = (x) => (x == null ? '?' : `×${x.toFixed(2)}`);
const ago = (d, now) => {
  const m = Math.round((now - new Date(d).getTime()) / 60000);
  return m < 60 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
};
const trend = (x) => (x == null ? '⚫' : x >= 2 ? '🚀' : x >= 1 ? '🟢' : x >= 0.5 ? '🟠' : '🔴');

// docs : documents de la collection tracking, du plus récent au plus ancien. Renvoie une liste de messages HTML.
export function buildRecap(docs, { hours, now = Date.now(), candidatesCount = null } = {}) {
  const alerts = docs.filter((d) => d.kind === 'alert').length;
  const head = [
    `📋 <b>Récap des ${hours} dernières heures</b>`,
    `${docs.length} match(s) suivi(s) : ${alerts} alerte(s) 🎯, ${docs.length - alerts} témoin(s) 👀` +
      (candidatesCount != null ? ` · ${candidatesCount} candidat(s) évalué(s) au total` : ''),
  ];
  if (!docs.length) {
    head.push('', 'Aucun match suivi sur cette période. Un témoin est suivi quand le meilleur candidat d\'un sujet a au moins 30/100 et 5 achats sur 5 min.');
    return [head.join('\n')];
  }
  head.push('<i>×1 = market cap de départ. Touche une adresse pour la copier.</i>');

  const blocks = docs.slice(0, MAX_ITEMS).map((d) => {
    const now_ = multiple(d.lastMc, d.entryMc);
    const max = multiple(d.maxMc, d.entryMc);
    const verdict = d.verdict ? ` · IA ${d.verdict}` : '';
    return [
      `${d.kind === 'alert' ? '🎯' : '👀'} <b>$${esc(d.symbol)}</b> · ${esc(d.name).slice(0, 40)} · ${d.final}/100${verdict}`,
      `📰 ${esc(d.storyTitle).slice(0, 90)}`,
      `${trend(now_)} MC départ ${usd(d.entryMc)} → ${fx(now_)} · max ${fx(max)} · il y a ${ago(d.startedAt, now)}${d.status === 'done' ? ' (terminé)' : ''}`,
      `<code>${esc(d.mint)}</code>`,
    ].join('\n');
  });
  if (docs.length > MAX_ITEMS) blocks.push(`… et ${docs.length - MAX_ITEMS} autre(s). Bilan complet : npm run results`);

  // Découpe en plusieurs messages sans couper un match en deux.
  const messages = [];
  let cur = head.join('\n');
  for (const b of blocks) {
    if (cur.length + b.length + 2 > MAX_MSG) {
      messages.push(cur);
      cur = b;
    } else {
      cur += `\n\n${b}`;
    }
  }
  messages.push(cur);
  return messages;
}

const HELP = [
  '🤖 <b>track_meme</b> : commandes',
  '/recap : matchs des dernières 24 h (alertés 🎯 ou non 👀), avec résultat et adresse du token',
  '/recap 6 : même chose sur les 6 dernières heures (1 à 168)',
  '/narratives : narratives 🔥 confirmées, ⏳ concentrées et 🌱 en formation sur pump.fun (part des nouveaux tokens, créateurs, actu liée, adresses)',
  '/fond : narratives de fond 👑 (restent d\'actualité, relancent des vagues) et candidates, avec ce qui leur manque',
  '/suivis : suivis en temps réel en cours (nouveaux tokens d\'une narrative alertée)',
  '/stop_N3 ou /stop N3 : arrêter le suivi N3 · /stop all : tout arrêter',
  '/operateur : usines à tokens Meteora (cycles en cours, heure de coupure médiane, exécutants suivis)',
  '/suivies : toutes les usines suivies (activité 24 h / 7 j, paper trading), avec /oublier_code pour chacune',
  '/papier [jours] : paper trading sur les usines suivies (résultats par stratégie et par usine, positions en cours)',
  '/reel [jours] : trading RÉEL (solde, délai des ventes, comparaison avec le papier) · /reel_on [capital] active, /reel_off arrête les achats, /reel_vendre vend tout, /reel_usine_code autorise une nouvelle config de l\'usine',
  '/pump [jours] : tokens pump.fun des créateurs suivis (achat à la création, vente à ×1,5 ou 10 s), papier et réel · /pump_on [mise] active le réel, /pump_off l\'arrête, /pump_vendre vend tout',
  '/usines : usines qui ont un cycle en cours maintenant ; /suivre_code pour recevoir ses alertes, /oublier_code pour les couper',
  '/help : cette aide',
].join('\n');

// Découpe des blocs HTML en messages de moins de MAX_MSG caractères, sans couper un bloc.
function splitBlocks(blocks) {
  const messages = [];
  let cur = '';
  for (const b of blocks) {
    if (cur && cur.length + b.length + 2 > MAX_MSG) {
      messages.push(cur);
      cur = b;
    } else {
      cur = cur ? `${cur}\n\n${b}` : b;
    }
  }
  if (cur) messages.push(cur);
  return messages;
}

export class TelegramCommands {
  constructor(db, telegram, { radar = null, live = null, fond = null, operators = null, paper = null, real = null, pump = null } = {}) {
    this.tracking = db.collection('tracking');
    this.candidates = db.collection('candidates');
    this.radar = radar;
    this.live = live;
    this.fond = fond;
    this.operators = operators;
    this.paper = paper;
    this.real = real;
    this.pump = pump;
    this.telegram = telegram;
    this.stopped = false;
    this.offset = 0;
    this.stats = { commands: 0, errors: 0 };
  }

  async start() {
    await this.telegram.setMyCommands([
      { command: 'recap', description: 'Matchs récents (alertés ou non) avec adresse' },
      { command: 'narratives', description: 'Narratives pump.fun : confirmées et en formation' },
      { command: 'fond', description: 'Narratives de fond et vagues en cours' },
      { command: 'suivis', description: 'Suivis en temps réel en cours' },
      { command: 'stop', description: 'Arrêter un suivi : /stop N3 ou /stop all' },
      { command: 'operateur', description: 'Usines à tokens Meteora : cycles et coupures' },
      { command: 'usines', description: 'Usines avec un cycle en cours, à suivre au choix' },
      { command: 'suivies', description: 'Toutes les usines suivies' },
      { command: 'papier', description: 'Paper trading : résultats et positions en cours' },
      { command: 'reel', description: 'Trading réel : état, solde, délai des ventes' },
      { command: 'pump', description: 'Tokens pump.fun des créateurs suivis : papier et réel' },
      { command: 'help', description: 'Aide' },
    ]).catch((e) => log.warn(`Telegram : menu des commandes non enregistré (${e.message})`));
    this.#loop();
  }

  stop() { this.stopped = true; }

  async #loop() {
    let failingSince = null;
    while (!this.stopped) {
      try {
        const updates = await this.telegram.getUpdates(this.offset);
        failingSince = null;
        for (const u of updates) {
          this.offset = u.update_id + 1;
          await this.#handle(u.message);
        }
      } catch (err) {
        // 409 : un autre processus lit les messages (ex. chevauchement pendant un redéploiement). On réessaie.
        const now = Date.now();
        if (!failingSince) failingSince = now;
        else if (now - failingSince > 120_000) {
          log.warn(`Telegram : lecture des commandes en échec depuis ${Math.round((now - failingSince) / 60000)} min (${err.message})`);
          failingSince = now;
        }
        await sleep(5000);
      }
    }
  }

  async #handle(msg) {
    if (!msg?.text || String(msg.chat?.id) !== String(this.telegram.chatId)) return;
    // Ignore les commandes envoyées pendant que le bot était arrêté depuis plus de 2 min.
    if (Date.now() / 1000 - msg.date > 120) return;
    const [cmd, arg] = msg.text.trim().split(/\s+/);
    const name = cmd.toLowerCase().replace(/@.*$/, '');
    try {
      if (name === '/recap') {
        this.stats.commands++;
        const hours = Math.min(168, Math.max(1, Number(arg) || 24));
        for (const html of await this.recap(hours)) await this.telegram.sendMessage(html, { silent: true });
      } else if (name === '/narratives') {
        this.stats.commands++;
        if (!this.radar) {
          await this.telegram.sendMessage('Radar de narratives désactivé.', { silent: true });
        } else {
          const themes = await this.radar.compute();
          const head = `🧭 <b>Radar de narratives</b> : ${themes.length ? `${themes.filter((t) => t.confirmed).length} confirmée(s), ${themes.filter((t) => t.concentrated && !t.confirmed).length} concentrée(s), ${themes.filter((t) => !t.concentrated).length} en formation` : 'aucune narrative en ce moment'}`;
          for (const html of splitBlocks([head, ...themes.map((t) => formatTheme(t))])) await this.telegram.sendMessage(html, { silent: true });
        }
      } else if (name === '/fond') {
        this.stats.commands++;
        const html = this.fond ? formatFond(await this.fond.snapshot()) : 'Narratives de fond désactivées.';
        for (const part of splitBlocks(html.split('\n\n'))) await this.telegram.sendMessage(part, { silent: true });
      } else if (name === '/suivis') {
        this.stats.commands++;
        await this.telegram.sendMessage(this.live ? formatWatches(this.live.active()) : 'Suivi en temps réel désactivé.', { silent: true });
      } else if (name === '/stop' || name.startsWith('/stop_')) {
        this.stats.commands++;
        const id = (name.startsWith('/stop_') ? name.slice(6) : String(arg ?? '')).trim().toUpperCase();
        if (!this.live) {
          await this.telegram.sendMessage('Suivi en temps réel désactivé.', { silent: true });
        } else if (!id) {
          await this.telegram.sendMessage(`Préciser le suivi : /stop N3, ou /stop all.\n\n${formatWatches(this.live.active())}`, { silent: true });
        } else {
          const stopped = await this.live.stopWatch(id === 'ALL' ? 'all' : id);
          await this.telegram.sendMessage(stopped.length ? `⏹️ Suivi arrêté : ${stopped.join(', ')}` : `Aucun suivi actif « ${id} ». /suivis pour la liste.`, { silent: true });
        }
      } else if (name === '/operateur' || name === '/operateurs') {
        this.stats.commands++;
        const html = this.operators ? formatOperators(await this.operators.snapshot()) : 'Observation des usines à tokens désactivée.';
        for (const part of splitBlocks(html.split('\n\n'))) await this.telegram.sendMessage(part, { silent: true });
      } else if (name === '/papier') {
        this.stats.commands++;
        const days = Math.min(60, Math.max(1, Number(arg) || 7));
        const parts = this.paper ? formatPaper(await this.paper.summary(days)) : ['Paper trading désactivé.'];
        for (const part of splitBlocks(parts)) await this.telegram.sendMessage(part, { silent: true });
      } else if (name === '/reel' || name.startsWith('/reel_')) {
        this.stats.commands++;
        const reply = (html) => this.telegram.sendMessage(html, { silent: true });
        if (!this.real) {
          await reply('Trading réel désactivé.');
        } else if (name === '/reel_on') {
          const r = await this.real.enable(arg ? Number(String(arg).replace(',', '.')) : null);
          await reply(r.error ? `❌ Trading réel non activé : ${r.error}.` : `🟢 <b>Trading RÉEL activé</b> : ${this.real.money.capital.toFixed(4)} SOL en jeu, réinvestis à chaque trade (moitié des gains mise de côté), solde ${r.balance.toFixed(4)} SOL. Le prochain token gradué des usines concernées sera acheté avec de l'argent réel. /reel_off pour arrêter.`);
        } else if (name === '/reel_usine' || name.startsWith('/reel_usine_')) {
          const code = (name.startsWith('/reel_usine_') ? name.slice(12) : String(arg ?? '')).toLowerCase();
          const r = await this.real.allowFactory(code);
          await reply(r.error ? `❌ ${r.error.replace(/</g, '&lt;')}.` : r.already ? `Le réel est déjà autorisé sur <b>${code}</b>.` : `✅ Le réel peut acheter sur <b>${code}</b> (nouvelle config de ${r.root}).${this.real.on ? '' : ' Il est arrêté pour le moment : /reel_on pour l\'activer.'}`);
        } else if (name === '/reel_off') {
          await this.real.disable();
          await reply(`⚪ <b>Trading réel arrêté</b> : plus aucun achat.${this.real.open.size ? ' La position en cours garde sa règle de sortie ; /reel_vendre pour la vendre maintenant.' : ''}`);
        } else if (name === '/reel_vendre') {
          const n = this.real.sellAll();
          await reply(n ? `Vente de ${n} position(s) lancée.` : 'Aucune position réelle à vendre.');
        } else if (name === '/reel') {
          for (const part of splitBlocks(formatLive(await this.real.summary(Math.min(60, Math.max(1, Number(arg) || 7)))))) await reply(part);
        } else {
          await reply('Commande inconnue : /reel, /reel_on, /reel_off, /reel_vendre ou /reel_usine_code.');
        }
      } else if (name === '/pump' || name.startsWith('/pump_')) {
        this.stats.commands++;
        const reply = (html) => this.telegram.sendMessage(html, { silent: true });
        if (!this.pump) {
          await reply('Trading pump.fun désactivé.');
        } else if (name === '/pump_on') {
          const r = await this.pump.enable(arg ? Number(String(arg).replace(',', '.')) : null);
          await reply(r.error ? `❌ Pump réel non activé : ${r.error}.` : `🟢 <b>Pump RÉEL activé</b> : ${r.stake} SOL par token (mise fixe, gains non réinvestis), solde ${r.balance.toFixed(4)} SOL. Le prochain token des créateurs suivis sera acheté à sa création, achat et vente par Helius Sender + Jito. /pump_off pour arrêter.`);
        } else if (name === '/pump_off') {
          await this.pump.disable();
          await reply(`⚪ <b>Pump réel arrêté</b> : plus aucun achat.${this.pump.open.size ? ' Les positions en cours gardent leur règle de sortie ; /pump_vendre pour les vendre maintenant.' : ''}`);
        } else if (name === '/pump_vendre') {
          const n = this.pump.sellAll();
          await reply(n ? `Vente de ${n} position(s) lancée.` : 'Aucune position pump réelle à vendre.');
        } else if (name === '/pump') {
          await reply(formatPump(await this.pump.summary(Math.min(60, Math.max(1, Number(arg) || 1)))));
        } else {
          await reply('Commande inconnue : /pump, /pump_on, /pump_off ou /pump_vendre.');
        }
      } else if (name === '/suivies') {
        this.stats.commands++;
        const paper = this.paper ? await this.paper.summary(7) : null;
        const parts = this.operators ? formatFollowed(await this.operators.followedList(), paper) : ['Observation des usines à tokens désactivée.'];
        for (const part of splitBlocks(parts)) await this.telegram.sendMessage(part, { silent: true });
      } else if (name === '/usines') {
        this.stats.commands++;
        const parts = this.operators ? formatFactories(await this.operators.factories()) : ['Observation des usines à tokens désactivée.'];
        for (const part of splitBlocks(parts)) await this.telegram.sendMessage(part, { silent: true });
      } else if (name === '/suivre' || name.startsWith('/suivre_') || name === '/oublier' || name.startsWith('/oublier_')) {
        this.stats.commands++;
        const follow = name.startsWith('/suivre');
        const code = name.includes('_') ? name.slice(name.indexOf('_') + 1) : arg;
        if (!this.operators) {
          await this.telegram.sendMessage('Observation des usines à tokens désactivée.', { silent: true });
        } else if (!code) {
          await this.telegram.sendMessage(`Préciser l'usine : ${follow ? '/suivre_code' : '/oublier_code'} (codes dans /usines).`, { silent: true });
        } else if (follow) {
          const r = await this.operators.followFactory(code);
          await this.telegram.sendMessage(r.error ? `❌ ${r.error}. /usines pour la liste.` : `✅ Alertes ${r.already ? 'déjà actives' : 'activées'} pour l'usine <b>${code}</b> : chacun de ses prochains tokens sera alerté dès sa création (🏭, puis ⏱️ et 🔴).${r.running ? ` Ses ${r.running} cycle(s) déjà en cours ne sont pas alertés.` : ''} /oublier_${code} pour arrêter.`, { silent: true });
        } else {
          const r = await this.operators.unfollowFactory(code);
          await this.telegram.sendMessage(r.error ? `❌ ${r.error}. /usines pour la liste.` : `⏹️ Alertes ${r.was ? 'coupées' : 'déjà inactives'} pour l'usine <b>${code}</b>${r.stopped ? ` (${r.stopped} cycle(s) en cours passés en silence)` : ''}. Ses cycles restent enregistrés.`, { silent: true });
        }
      } else if (name === '/help' || name === '/start') {
        this.stats.commands++;
        await this.telegram.sendMessage(HELP, { silent: true });
      }
    } catch (err) {
      this.stats.errors++;
      log.warn(`Telegram : commande ${name} en échec (${err.message})`);
    }
  }

  async recap(hours, now = Date.now()) {
    const since = new Date(now - hours * 3600_000);
    const [docs, candidatesCount] = await Promise.all([
      this.tracking.find({ startedAt: { $gte: since } }).sort({ startedAt: -1 }).toArray(),
      this.candidates.countDocuments({ updatedAt: { $gte: since } }),
    ]);
    return buildRecap(docs, { hours, now, candidatesCount });
  }
}
