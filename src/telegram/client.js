// Client minimal de l'API Bot Telegram : envoi de messages HTML, respect des limites (429 retry_after).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TelegramClient {
  constructor({ token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID, fetchImpl = fetch } = {}) {
    if (!token || !chatId) throw new Error('TELEGRAM_BOT_TOKEN et TELEGRAM_CHAT_ID requis dans .env');
    this.base = `https://api.telegram.org/bot${token}`;
    this.chatId = chatId;
    this.fetch = fetchImpl;
    this.lastSendAt = 0;
  }

  async #call(method, body, attempts = 3, timeoutMs = 15_000) {
    for (let i = 1; ; i++) {
      let data;
      try {
        const res = await this.fetch(`${this.base}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        data = await res.json();
      } catch (err) {
        // Erreur réseau : nouvelle tentative.
        if (i >= attempts) throw new Error(`Telegram ${method} : ${err.message}`);
        await sleep(2000 * i);
        continue;
      }
      if (data.ok) return data.result;
      const retryAfter = data.parameters?.retry_after;
      if (retryAfter && i < attempts) {
        await sleep((retryAfter + 1) * 1000);
        continue;
      }
      if (data.error_code >= 500 && i < attempts) {
        await sleep(2000 * i);
        continue;
      }
      // 400/403 : message invalide ou bot bloqué, inutile de réessayer.
      throw Object.assign(new Error(`Telegram ${method} : ${data.error_code} ${data.description}`), { permanent: data.error_code < 500 && !retryAfter });
    }
  }

  // Au plus 1 message par seconde dans un même chat (limite Telegram).
  // replyTo : identifiant d'un message précédent (le nouveau message s'affiche en réponse).
  async sendMessage(html, { silent = false, replyTo = null } = {}) {
    const wait = this.lastSendAt + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastSendAt = Date.now();
    return this.#call('sendMessage', {
      chat_id: this.chatId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      disable_notification: silent,
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    });
  }

  // Attente longue des nouveaux messages reçus par le bot (une seule tentative : la boucle d'appel gère les erreurs).
  getUpdates(offset, waitSec = 25) {
    return this.#call('getUpdates', { offset, timeout: waitSec, allowed_updates: ['message'] }, 1, (waitSec + 10) * 1000);
  }

  // Liste des commandes affichée dans le menu « / » de Telegram.
  setMyCommands(commands) {
    return this.#call('setMyCommands', { commands });
  }
}
