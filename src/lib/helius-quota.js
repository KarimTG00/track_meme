// Quota Helius épuisé (« max usage reached », HTTP 429) : le bot devient aveugle sans erreur visible.
// On prévient une fois par période, puis quand Helius répond de nouveau.
import { log } from './logger.js';

const EVERY_MS = 6 * 3600_000;
let notify = null;
let exhaustedAt = 0;
let lastAlertAt = 0;

// fn(html) : envoi Telegram (branché dans index.js).
export function onHeliusQuota(fn) { notify = fn; }

export function heliusExhausted() { return exhaustedAt > 0; }

// À appeler sur une réponse en échec. Renvoie true si c'est le quota épuisé.
export function checkHelius(status, text, now = Date.now()) {
  if (status !== 429 || !/max usage/i.test(String(text ?? ''))) return false;
  if (!exhaustedAt) exhaustedAt = now;
  if (now - lastAlertAt >= EVERY_MS) {
    lastAlertAt = now;
    log.warn('Helius : quota de crédits épuisé (max usage reached), prix et usines ne sont plus suivis');
    Promise.resolve(notify?.('⛔ <b>Helius : quota de crédits épuisé</b>\nLe bot ne reçoit plus les prix pump.fun ni les lancements des usines. Ajoute des crédits sur Helius ou attends la remise à zéro du quota.')).catch(() => {});
  }
  return true;
}

// À appeler sur une réponse réussie : prévient du retour si le quota était épuisé.
export function heliusOk(now = Date.now()) {
  if (!exhaustedAt) return;
  const min = Math.round((now - exhaustedAt) / 60_000);
  exhaustedAt = 0;
  lastAlertAt = 0;
  log.notice(`Helius répond de nouveau (coupure de ${min} min)`);
  Promise.resolve(notify?.(`✅ <b>Helius répond de nouveau</b> après ${min} min de coupure.`)).catch(() => {});
}
