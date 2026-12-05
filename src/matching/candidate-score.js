// Score final /100 d'un candidat (token, sujet) et raisons d'élimination.
//   correspondance 30 + achats 5 min 25 + accélération 20 + holders 15 + ratio achats/ventes et réseaux 10
import { matchingConfig } from './token-search.js';
import { safetyVerdict } from './safety.js';

const S = matchingConfig.score;
const safetyCfg = matchingConfig.safety;
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const r1 = (x) => Math.round(x * 10) / 10;

// c : { token, matchScore, reasons } ; market : données DexScreener ou null ; safety : SafetyChecker.check ou null ;
// verdict : { verdict, reason } ou null ; story : sujet (pour l'âge relatif).
export function scoreCandidate({ c, market, safety, verdict, story }) {
  const parts = {};
  let matchPart = (c.matchScore / 100) * 30;
  if (verdict?.verdict === 'uncertain') matchPart *= 0.7;
  parts.match = r1(matchPart);

  const m = market;
  parts.buys = r1(m ? clamp01(m.buys5m / S.buys5mFull) * 25 : 0);
  // L'accélération ne compte qu'avec de l'activité réelle (un token de 10 min a toujours vol5m = vol1h).
  const activity = m ? clamp01((m.buys5m + m.sells5m) / S.activityFull) : 0;
  parts.acceleration = r1(m ? clamp01(m.acceleration / S.accelerationFull) * 20 * activity : 0);

  // Holders : 15 si le top 10 (hors curve) <= top10PctFull, 0 à maxTop10Pct. Inconnu : moitié.
  const top10 = safety?.holders?.top10Pct;
  parts.holders = r1(top10 == null ? 7.5 : clamp01((safetyCfg.maxTop10Pct - top10) / (safetyCfg.maxTop10Pct - S.top10PctFull)) * 15);

  parts.flow = r1(m ? (clamp01((m.buyRatio - 0.5) * 2) * 6 + (m.socials > 0 ? 4 : 0)) * activity : 0);
  const final = Math.round(parts.match + parts.buys + parts.acceleration + parts.holders + parts.flow);

  const { out, warn } = safetyVerdict(safety);
  if (verdict?.verdict === 'no') out.push(`IA : sans rapport (${verdict.reason})`);

  // Un token créé bien avant l'actu n'est pas « né de l'actu » (sauf ticker exact avec de l'activité).
  const storyStart = new Date(story.firstSeenAt).getTime();
  const created = new Date(c.token.createdAt).getTime();
  const earlyMin = (storyStart - created) / 60_000;
  const exactTicker = c.reasons.some((x) => x.startsWith('ticker exact'));
  if (earlyMin > safetyCfg.createdBeforeStoryMinutes && !(exactTicker && (m?.buys5m ?? 0) > 0)) {
    out.push(`créé ${Math.round(earlyMin / 60)} h avant l'actu`);
  }
  if (!m) warn.push('pas encore sur DexScreener');
  return { final, parts, eliminated: out, warnings: warn };
}
