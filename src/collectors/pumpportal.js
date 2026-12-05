// Flux temps réel des créations de tokens pump.fun via PumpPortal.
// Une seule connexion, reconnexion automatique avec délai croissant, détection de silence.
import { EventEmitter } from 'node:events';
import { config } from '../config.js';
import { log } from '../lib/logger.js';

export class PumpPortalStream extends EventEmitter {
  constructor(opts = config.pumpportal) {
    super();
    this.opts = opts;
    this.ws = null;
    this.stopped = false;
    this.attempt = 0;
    this.disconnectedAt = null;
    this.silenceTimer = null;
  }

  start() {
    this.stopped = false;
    this.#connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.silenceTimer);
    this.ws?.close();
  }

  #connect() {
    const ws = new WebSocket(this.opts.url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.attempt = 0;
      ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      log.info('PumpPortal connecté, abonné aux nouveaux tokens');
      if (this.disconnectedAt) {
        this.emit('gap', { from: this.disconnectedAt, to: new Date() });
        this.disconnectedAt = null;
      }
      this.#armSilenceTimer();
    });

    ws.addEventListener('message', (ev) => {
      this.#armSilenceTimer();
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.mint && msg.txType === 'create') this.emit('token', msg);
    });

    ws.addEventListener('error', () => { /* suivi d'un close : on gère là-bas */ });

    ws.addEventListener('close', () => {
      clearTimeout(this.silenceTimer);
      if (this.ws !== ws) return; // ancienne socket déjà remplacée
      if (this.stopped) return;
      this.disconnectedAt ??= new Date();
      const delay = Math.min(this.opts.reconnectMaxMs, this.opts.reconnectMinMs * 2 ** this.attempt++);
      log.warn(`PumpPortal déconnecté, reconnexion dans ${Math.round(delay / 1000)} s`);
      setTimeout(() => !this.stopped && this.#connect(), delay);
    });
  }

  #armSilenceTimer() {
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      log.warn(`PumpPortal silencieux depuis ${this.opts.silenceTimeoutMs / 1000} s, reconnexion`);
      this.ws?.close();
    }, this.opts.silenceTimeoutMs);
  }
}
