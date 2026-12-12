// Écoute en direct de pools finaux DAMM v2 (WebSocket Helius, commitment processed : le plus rapide).
// Sert à voir l'arrêt des échanges d'une usine, que le relevé toutes les 2 s verrait trop tard.
//   - accountSubscribe sur chaque pool : le prix change à chaque échange (liquidité et prix lus dans le compte) ;
//   - slotSubscribe comme battement : sans lui, une connexion figée ressemblerait à un arrêt des échanges.
// La connexion s'ouvre au premier pool écouté et se ferme quand il n'y en a plus.
import { log } from '../lib/logger.js';
import { decodeDamm } from './watch.js';

// SOL du pool d'après sa liquidité (pool sur toute la plage de prix), sans lire le coffre.
export const dammSol = (d) => Number((d.liquidity * d.sqrt) >> 128n) / 1e9;

export class PoolFeed {
  constructor({ url, WebSocketImpl = globalThis.WebSocket, onUpdate = () => {}, deadMs = 15_000, name = 'Papier' } = {}) {
    this.url = url;
    this.WebSocket = WebSocketImpl;
    this.onUpdate = onUpdate; // (adresse, état, échange ?) à chaque changement du pool
    this.deadMs = deadMs;
    this.pools = new Map(); // adresse -> { sqrt, liquidity, sol, slot, at, lastSwapAt, lastSwapSlot, live }
    this.pending = new Map(); // id de requête -> { kind, address }
    this.subs = new Map(); // abonnement -> adresse
    this.reqId = 0;
    this.lastSlotAt = 0;
    this.slot = 0;
    this.isOwn = null; // (adresse, ancien prix, nouvel état) -> vrai si l'échange est le nôtre
    this.name = name; // préfixe des messages de log
    this.slotTimes = new Map(); // slot -> heure d'arrivée chez nous (mesure du délai des vrais ordres)
  }

  watch(address) {
    if (this.pools.has(address)) return;
    this.pools.set(address, { live: false });
    if (this.ws) this.#subscribe(address);
    else if (!this.reconnectTimer) this.#connect();
  }

  unwatch(address) {
    if (!this.pools.delete(address)) return;
    for (const [sub, a] of this.subs) if (a === address) { this.subs.delete(sub); this.#send('accountUnsubscribe', [sub]); }
    if (!this.pools.size) this.stop();
  }

  stop() {
    const ws = this.ws;
    this.ws = null;
    clearInterval(this.beat);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.attempt = 0;
    this.pools.clear(); this.subs.clear(); this.pending.clear();
    this.lastSlotAt = 0;
    try { ws?.close(); } catch { /* déjà fermée */ }
  }

  // La connexion reçoit-elle toujours les slots ? (sinon un silence ne veut rien dire)
  alive(now = Date.now(), maxMs = 800) { return this.ws?.readyState === 1 && now - this.lastSlotAt <= maxMs; }

  #send(method, params) {
    if (this.ws?.readyState !== 1) return null;
    const id = ++this.reqId;
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }));
    return id;
  }

  #subscribe(address) {
    const id = this.#send('accountSubscribe', [address, { encoding: 'base64', commitment: 'processed' }]);
    if (id) this.pending.set(id, address);
  }

  #connect() {
    this.reconnectTimer = null;
    const ws = new this.WebSocket(this.url);
    this.ws = ws;
    this.openedAt = Date.now();
    clearInterval(this.beat);
    this.beat = setInterval(() => { if (Date.now() - Math.max(this.lastSlotAt, this.openedAt) > this.deadMs) this.#retry(ws); }, 2000);
    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.#send('slotSubscribe');
      for (const a of this.pools.keys()) this.#subscribe(a);
    });
    ws.addEventListener('message', (ev) => { if (this.ws === ws) this.#message(ev.data); });
    ws.addEventListener('close', () => this.#retry(ws));
    ws.addEventListener('error', () => { /* suivi d'un close */ });
  }

  #retry(ws) {
    if (this.ws !== ws) return;
    this.ws = null;
    clearInterval(this.beat);
    this.subs.clear(); this.pending.clear();
    // Échanges manqués pendant la coupure : l'activité doit être revue avant de parler de silence.
    for (const s of this.pools.values()) { s.live = false; s.lastSwapAt = null; }
    try { ws.close(); } catch { /* déjà fermée */ }
    this.attempt = (this.attempt ?? 0) + 1;
    const delay = Math.min(30_000, 500 * 2 ** (this.attempt - 1));
    if (this.attempt === 1 || this.attempt % 5 === 0) log.warn(`${this.name} : écoute des pools coupée, reconnexion dans ${delay / 1000} s`);
    this.reconnectTimer = setTimeout(() => this.#connect(), delay);
  }

  #message(data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const now = Date.now();
    if (msg.id != null) {
      const address = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (address && msg.error) log.warn(`${this.name} : écoute du pool ${address} refusée (${msg.error.message})`);
      else if (address && this.pools.has(address)) this.subs.set(msg.result, address);
      else if (address && msg.result != null) this.#send('accountUnsubscribe', [msg.result]); // plus utile entre-temps
      return;
    }
    if (msg.method === 'slotNotification') { this.lastSlotAt = now; this.attempt = 0; this.slot = msg.params.result.slot; this.slotTimes.set(this.slot, now); if (this.slotTimes.size > 1000) this.slotTimes.delete(this.slotTimes.keys().next().value); return; }
    if (msg.method !== 'accountNotification') return;
    const address = this.subs.get(msg.params.subscription);
    const s = this.pools.get(address);
    const value = msg.params.result?.value;
    if (!s || !value) return;
    const d = decodeDamm(Buffer.from(value.data[0], 'base64'));
    // Un échange change le prix ; un ajout de liquidité ou une collecte de frais, non.
    const swap = d.liquidity > 0n && (s.sqrt != null && d.sqrt !== s.sqrt) && !this.isOwn?.(address, s.sqrt, d);
    const slot = msg.params.result.context?.slot ?? this.slot;
    Object.assign(s, { sqrt: d.sqrt, liquidity: d.liquidity, sol: dammSol(d), slot, at: now, live: true });
    if (swap) { s.lastSwapAt = now; s.lastSwapSlot = slot; }
    this.onUpdate(address, s, swap);
  }
}
