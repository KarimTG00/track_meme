// Étape 5 : envoie sur Telegram les alertes en attente (collection alerts, status pending_send).
// Statuts : pending_send -> sending -> sent | failed | expired (alerte trop vieille, marché périmé).
import { log } from '../lib/logger.js';
import { matchingConfig } from '../matching/token-search.js';
import { formatAlert } from './format.js';

const cfg = matchingConfig.telegram;

export class AlertNotifier {
  constructor(db, telegram) {
    this.alerts = db.collection('alerts');
    this.telegram = telegram;
    this.timer = null;
    this.running = false;
    this.stats = { sent: 0, failed: 0, expired: 0 };
  }

  async start() {
    // Un envoi interrompu par un arrêt est remis en attente (risque faible de doublon, préférable à une alerte perdue).
    await this.alerts.updateMany({ status: 'sending' }, { $set: { status: 'pending_send' } });
    this.timer = setInterval(() => this.flush(), cfg.pollSec * 1000);
    this.flush();
  }

  stop() { clearInterval(this.timer); }

  // Appelé aussi dès qu'une alerte est créée.
  async flush() {
    if (this.running) return;
    this.running = true;
    try {
      const expiredBefore = new Date(Date.now() - cfg.maxAgeMinutes * 60_000);
      const exp = await this.alerts.updateMany(
        { status: 'pending_send', createdAt: { $lt: expiredBefore } },
        { $set: { status: 'expired', updatedAt: new Date() } },
      );
      if (exp.modifiedCount) {
        this.stats.expired += exp.modifiedCount;
        log.warn(`Telegram : ${exp.modifiedCount} alerte(s) trop ancienne(s), non envoyée(s)`);
      }
      for (;;) {
        // Réservation atomique : une alerte n'est envoyée qu'une fois, même avec deux processus.
        const alert = await this.alerts.findOneAndUpdate(
          { status: 'pending_send' },
          { $set: { status: 'sending', updatedAt: new Date() }, $inc: { attempts: 1 } },
          { sort: { createdAt: 1 }, returnDocument: 'after' },
        );
        if (!alert) break;
        await this.#send(alert);
      }
    } catch (err) {
      log.error('Telegram', err.message);
    } finally {
      this.running = false;
    }
  }

  async #send(alert) {
    try {
      const msg = await this.telegram.sendMessage(formatAlert(alert));
      await this.alerts.updateOne({ _id: alert._id }, { $set: { status: 'sent', sentAt: new Date(), telegramMessageId: msg.message_id }, $unset: { lastError: '' } });
      this.stats.sent++;
      log.notice(`Telegram : alerte $${alert.symbol} envoyée`);
    } catch (err) {
      const giveUp = err.permanent || alert.attempts >= cfg.maxAttempts;
      await this.alerts.updateOne({ _id: alert._id }, { $set: { status: giveUp ? 'failed' : 'pending_send', lastError: err.message, updatedAt: new Date() } });
      if (giveUp) this.stats.failed++;
      log.error(`Telegram : échec de l'alerte $${alert.symbol} (${giveUp ? 'abandon' : 'nouvelle tentative'}) : ${err.message}`);
    }
  }
}
