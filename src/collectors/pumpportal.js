// Flux temps réel des créations de tokens pump.fun via PumpPortal.
// Une seule connexion, reconnexion automatique avec délai croissant, détection de silence.
// Une connexion qui reste bloquée (ni ouverte ni fermée) est abandonnée après connectTimeoutMs.
// Échanges d'un token (subscribeTrades) : sur la même connexion (demandé par PumpPortal), réabonnés après une reconnexion.
import { EventEmitter } from 'node:events';
import { config } from '../config.js';
import { log } from '../lib/logger.js';

export class PumpPortalStream extends EventEmitter {
  constructor(opts = config.pumpportal) {
    super();
    this.opts = { connectTimeoutMs: 15_000, ...opts };
    this.ws = null;
    this.stopped = false;
    this.attempt = 0;
    this.disconnectedAt = null;
    this.silenceTimer = null;
    this.connectTimer = null;
    this.reconnectTimer = null;
    this.tradeKeys = new Map(); // token -> nombre d'abonnés (suivi des créateurs, trading pump.fun) ; échanges émis en 'trade'
  }

  // Plusieurs modules peuvent suivre le même token : désabonnement seulement quand le dernier a fini.
  subscribeTrades(mints) {
    const keys = mints.filter((m) => !this.tradeKeys.has(m));
    for (const m of mints) this.tradeKeys.set(m, (this.tradeKeys.get(m) ?? 0) + 1);
    if (keys.length) this.#send({ method: 'subscribeTokenTrade', keys });
  }

  unsubscribeTrades(mints) {
    const keys = [];
    for (const m of mints) {
      const n = this.tradeKeys.get(m);
      if (!n) continue;
      if (n > 1) this.tradeKeys.set(m, n - 1); else { this.tradeKeys.delete(m); keys.push(m); }
    }
    if (keys.length) this.#send({ method: 'unsubscribeTokenTrade', keys });
  }

  #send(obj) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  start() {
    this.stopped = false;
    this.#connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.silenceTimer);
    clearTimeout(this.connectTimer);
    clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }

  #connect() {
    let ws;
    try {
      ws = new WebSocket(this.opts.url);
    } catch (err) {
      this.#retry(`connexion impossible (${err.message})`);
      return;
    }
    this.ws = ws;

    // Garde-fou : sans ouverture dans le délai, on abandonne cette socket et on réessaie.
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      if (this.ws === ws && ws.readyState !== WebSocket.OPEN) this.#abandon(ws, `connexion sans réponse après ${this.opts.connectTimeoutMs / 1000} s`);
    }, this.opts.connectTimeoutMs);

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      clearTimeout(this.connectTimer);
      this.attempt = 0;
      ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      if (this.tradeKeys.size) ws.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: [...this.tradeKeys.keys()] }));
      if (this.disconnectedAt) {
        const s = Math.round((Date.now() - this.disconnectedAt.getTime()) / 1000);
        log.notice(`PumpPortal reconnecté après ${s} s de coupure`);
        this.emit('gap', { from: this.disconnectedAt, to: new Date() });
        this.disconnectedAt = null;
      } else {
        log.info('PumpPortal connecté, abonné aux nouveaux tokens');
      }
      this.#armSilenceTimer(ws);
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      this.#armSilenceTimer(ws);
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.mint && msg.txType === 'create') this.emit('token', msg);
      else if (msg.mint && (msg.txType === 'buy' || msg.txType === 'sell')) this.emit('trade', msg);
    });

    ws.addEventListener('error', () => { /* suivi d'un close : on gère là-bas */ });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return; // socket déjà abandonnée ou remplacée
      this.#retry(`déconnecté${ev.code ? ` (code ${ev.code})` : ''}`);
    });
  }

  // Abandonne une socket bloquée ou silencieuse sans attendre son événement close (qui peut ne jamais venir).
  #abandon(ws, reason) {
    if (this.ws !== ws) return;
    this.ws = null;
    try { ws.close(); } catch { /* déjà fermée */ }
    this.#retry(reason);
  }

  #retry(reason) {
    clearTimeout(this.silenceTimer);
    clearTimeout(this.connectTimer);
    if (this.stopped) return;
    this.ws = null;
    this.disconnectedAt ??= new Date();
    const delay = Math.min(this.opts.reconnectMaxMs, this.opts.reconnectMinMs * 2 ** this.attempt++);
    // Premier échec et rappels espacés seulement, pour ne pas saturer la console.
    if (this.attempt === 1 || this.attempt % 5 === 0) {
      log.warn(`PumpPortal ${reason}, reconnexion dans ${Math.round(delay / 1000)} s (tentative ${this.attempt})`);
    }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => !this.stopped && this.#connect(), delay);
  }

  #armSilenceTimer(ws) {
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      this.#abandon(ws, `silencieux depuis ${this.opts.silenceTimeoutMs / 1000} s`);
    }, this.opts.silenceTimeoutMs);
  }
}
