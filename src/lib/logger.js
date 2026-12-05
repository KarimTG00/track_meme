// Logs horodatés avec niveau. Par défaut, seuls les problèmes (warn, error) et les événements
// importants (notice : démarrage, alerte) s'affichent. LOG_LEVEL=info dans .env pour tout voir.
//   info   : détails de fonctionnement (stats chaque minute, sujets, tokens liés…)
//   notice : événements importants (démarrage, alerte envoyée, retour à la normale)
//   warn   : problème non bloquant (source en échec, reconnexion…)
//   error  : erreur
const LEVELS = { info: 0, notice: 1, warn: 2, error: 3 };
// Lu à chaque appel : le .env peut être chargé après l'import de ce module.
const threshold = () => LEVELS[String(process.env.LOG_LEVEL || 'notice').toLowerCase()] ?? LEVELS.notice;
const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

export const log = {
  info: (...a) => { if (threshold() <= LEVELS.info) console.log(ts(), 'INFO ', ...a); },
  notice: (...a) => { if (threshold() <= LEVELS.notice) console.log(ts(), 'NOTE ', ...a); },
  warn: (...a) => { if (threshold() <= LEVELS.warn) console.warn(ts(), 'WARN ', ...a); },
  error: (...a) => console.error(ts(), 'ERROR', ...a),
  get verbose() { return threshold() <= LEVELS.info; },
};
