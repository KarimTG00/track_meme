// Ordres pump.fun (bonding curve) écrits à la main, sur le modèle de vrais échanges relevés le 2026-12-17 :
//   - achat : instruction buy_exact_sol_in (SOL dépensé exact, minimum de jetons reçus) ;
//   - vente : instruction sell (nombre de jetons, minimum de SOL reçu).
// Comptes vérifiés sur la chaîne et par simulation. Frais lus dans les journaux de pump.fun : 0,95 % protocole + 0,30 % créateur.
import { findPda, unb58, ataOf, budget, createAta, closeAccount, w, r, u64le, TOKEN_2022 } from './solana.js';
import { b58 } from '../operators/watch.js';

export const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const FEE_PROGRAM = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ';
const SYSTEM = '11111111111111111111111111111111';
const GLOBAL = '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf';
const EVENT_AUTHORITY = 'Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1';
const GLOBAL_VOLUME = 'Hq2wp8uJ9jCPsYgNHex8RtqdvMPfVGoYwjvF1ATiwn2Y';
const FEE_CONFIG = '8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt';
// Destinataires des frais du protocole (liste du compte global) : n'importe lequel est accepté, on alterne.
export const FEE_RECIPIENTS = ['Eh7hTLi6iMbT55jAEYVgtN5QaSb6z9Ytzwxs2LGG5qg4', 'BWNNnhN6id5j71h5wfkzmXjnV2fgF9zA61FqGJJjnakw', '2aSWZ3QXsNLVVBr1UB1HxSw7sqMRR2pv2qa5ohsTi5Gp', 'Fso3Ggq2Um1pQT6Uzq8wDicgRh62vANYZUT8uqJd2fXh'];
// Comptes du programme de frais demandés en dernier (plusieurs équivalents, pour répartir les écritures).
export const FEE_SHARDS = ['GXPFM2caqTtQYC2cJ5yJRi9VDkpsYZXzYdwYpGnLmtDL', '5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD', 'EHAAiTxcdDwQ3U4bU6YcMsQGaekdzLS3B5SmYo46kJtL', '3BpXnfJaUTiwXnJNe7Ej1rcbzqTTQUvLShZaWazebsVR', '9M4giFFMxmFGXtc3feFzRai56WbBqehoSeRE5GK7gf7'];
const BUY_EXACT_SOL_IN = Buffer.from('38fc74089edfcd5f', 'hex');
const SELL = Buffer.from('33e685a4017f83ad', 'hex');
export const FEE_BPS = 125;
const pick = (a) => a[Math.floor(Math.random() * a.length)];

export const bondingCurveOf = (mint) => findPda([Buffer.from('bonding-curve'), unb58(mint)], PUMP);
const bondingCurveV2Of = (mint) => findPda([Buffer.from('bonding-curve-v2'), unb58(mint)], PUMP);
const creatorVaultOf = (creator) => findPda([Buffer.from('creator-vault'), unb58(creator)], PUMP);
const userVolumeOf = (user) => findPda([Buffer.from('user_volume_accumulator'), unb58(user)], PUMP);

// Compte de la courbe : réserves virtuelles et réelles, créateur (qui touche ses frais), terminée ou non.
export function decodeCurve(b) {
  const u = (o) => b.readBigUInt64LE(o);
  return { vTokens: u(8), vSol: u(16), realTokens: u(24), realSol: u(32), supply: u(40), complete: b[48] === 1, creator: b58(b.subarray(49, 81)), mayhem: b[81] === 1 };
}

// Jetons reçus pour `lamports` dépensés (frais retirés d'abord), et SOL reçu pour `tokens` vendus (frais retirés ensuite).
export function quoteBuy(c, lamports) {
  const net = (BigInt(lamports) * 10_000n) / BigInt(10_000 + FEE_BPS);
  const k = c.vSol * c.vTokens;
  return c.vTokens - k / (c.vSol + net) - 1n;
}
export function quoteSell(c, tokens) {
  const k = c.vSol * c.vTokens;
  const gross = c.vSol - k / (c.vTokens + BigInt(tokens));
  return (gross * BigInt(10_000 - FEE_BPS)) / 10_000n;
}

// p : { mint, creator, program (programme du jeton, Token-2022 pour les tokens récents) }
function accountsFor(owner, p) {
  const curve = bondingCurveOf(p.mint);
  return { curve, curveTokens: ataOf(curve, p.mint, p.program), user: ataOf(owner, p.mint, p.program), vault: creatorVaultOf(p.creator), v2: bondingCurveV2Of(p.mint) };
}

export function pumpBuyInstructions(owner, p, { lamports, minTokens, priorityLamports, units = 150_000 }) {
  const a = accountsFor(owner, p);
  return [
    ...budget(units, priorityLamports),
    createAta(owner, a.user, p.mint, p.program),
    {
      program: PUMP,
      keys: [r(GLOBAL), w(pick(FEE_RECIPIENTS)), r(p.mint), w(a.curve), w(a.curveTokens), w(a.user), w(owner, true), r(SYSTEM), r(p.program), w(a.vault), r(EVENT_AUTHORITY), r(PUMP), r(GLOBAL_VOLUME), w(userVolumeOf(owner)), r(FEE_CONFIG), r(FEE_PROGRAM), r(a.v2), w(pick(FEE_SHARDS))],
      data: Buffer.concat([BUY_EXACT_SOL_IN, u64le(lamports), u64le(minTokens), Buffer.from([1])]),
    },
  ];
}

// Vente de tout le solde, puis fermeture du compte de jetons (sa caution revient au portefeuille).
export function pumpSellInstructions(owner, p, { tokens, minLamports, priorityLamports, units = 120_000, close = true }) {
  const a = accountsFor(owner, p);
  return [
    ...budget(units, priorityLamports),
    {
      program: PUMP,
      keys: [r(GLOBAL), w(pick(FEE_RECIPIENTS)), r(p.mint), w(a.curve), w(a.curveTokens), w(a.user), w(owner, true), r(SYSTEM), w(a.vault), r(p.program), r(EVENT_AUTHORITY), r(PUMP), r(FEE_CONFIG), r(FEE_PROGRAM), r(a.v2), w(pick(FEE_SHARDS))],
      data: Buffer.concat([SELL, u64le(tokens), u64le(minLamports)]),
    },
    ...(close ? [closeAccount(owner, a.user, p.program)] : []),
  ];
}

export { TOKEN_2022 };
