// Transactions Solana écrites à la main (aucune dépendance : rien d'externe ne touche à la clé privée).
//   - clé du portefeuille (base58 de 64 octets comme l'exporte Phantom, ou tableau JSON de la CLI Solana) ;
//   - adresses dérivées (comptes de jetons associés), message « legacy », signature ed25519 (crypto de Node) ;
//   - instructions d'achat et de vente sur un pool Meteora DAMM v2, copiées de vrais échanges (2026-12-12).
import { createHash, createPrivateKey, createPublicKey, sign as edSign } from 'node:crypto';
import { b58, DAMM } from '../operators/watch.js';

export const WSOL = 'So11111111111111111111111111111111111111112';
export const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SYSTEM = '11111111111111111111111111111111';
const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const BUDGET = 'ComputeBudget111111111111111111111111111111';
const POOL_AUTHORITY = 'HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC';
const EVENT_AUTHORITY = '3rmHSu74h1ZcmAisVcWerTCiRDQbUrBKmcwptYGjHfet';
const SWAP = Buffer.from('414b3f4ceb5b5b88', 'hex'); // instruction swap2 (celle des vrais échanges) : montant, minimum reçu, mode 0 = montant d'entrée exact

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function unb58(s) {
  let n = 0n;
  for (const c of s) { const i = ALPHABET.indexOf(c); if (i < 0) throw new Error('base58 invalide'); n = n * 58n + BigInt(i); }
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const zeros = s.match(/^1*/)[0].length;
  return Buffer.concat([Buffer.alloc(zeros), n ? Buffer.from(hex, 'hex') : Buffer.alloc(0)]);
}

// --- Portefeuille ---
// Les messages d'erreur ne contiennent jamais la valeur fournie.
export function loadWallet(secret) {
  let raw;
  try { raw = secret.trim().startsWith('[') ? Buffer.from(JSON.parse(secret)) : unb58(secret.trim()); } catch { throw new Error('clé privée illisible (attendu : base58 de Phantom ou tableau JSON)'); }
  if (raw.length !== 64) throw new Error('clé privée : 64 octets attendus');
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), raw.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  const pub = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  if (!pub.equals(raw.subarray(32))) throw new Error('clé privée incohérente (la partie publique ne correspond pas)');
  return { address: b58(pub), sign: (message) => edSign(null, message, privateKey) };
}

// --- Adresses dérivées ---
const Q = 2n ** 255n - 19n;
const mod = (a) => ((a % Q) + Q) % Q;
function pow(b, e) { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = mod(r * b); b = mod(b * b); e >>= 1n; } return r; }
const D = mod(-121665n * pow(121666n, Q - 2n));
// Une adresse dérivée ne doit pas être un point de la courbe ed25519 (sinon une clé privée pourrait exister).
function onCurve(bytes) {
  const le = Buffer.from(bytes);
  le[31] &= 0x7f;
  const y = mod(BigInt(`0x${Buffer.from(le).reverse().toString('hex')}`));
  const y2 = mod(y * y);
  const l = pow(mod(y2 - 1n) * mod(D * y2 + 1n), (Q - 1n) / 2n);
  return l === 1n || l === 0n;
}
export function findPda(seeds, program) {
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash('sha256').update(Buffer.concat([...seeds, Buffer.from([bump]), unb58(program), Buffer.from('ProgramDerivedAddress')])).digest();
    if (!onCurve(h)) return b58(h);
  }
  throw new Error('adresse dérivée introuvable');
}
export const ataOf = (owner, mint, program) => findPda([unb58(owner), unb58(program), unb58(mint)], ATA);

// --- Instructions ---
export const w = (key, signer = false) => ({ key, signer, writable: true });
export const r = (key, signer = false) => ({ key, signer, writable: false });
export const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
export const budget = (units, lamports) => [
  { program: BUDGET, keys: [], data: Buffer.concat([Buffer.from([2]), u32le(units)]) },
  { program: BUDGET, keys: [], data: Buffer.concat([Buffer.from([3]), u64le(Math.floor((lamports * 1e6) / units))]) },
];
export const createAta = (owner, ata, mint, program) => ({ program: ATA, keys: [w(owner, true), w(ata), r(owner), r(mint), r(SYSTEM), r(program)], data: Buffer.from([1]) });
export const closeAccount = (owner, account, program) => ({ program, keys: [w(account), w(owner), r(owner, true)], data: Buffer.from([9]) });

// p : { pool, mint, tokenVault, solVault, program } ; le token est toujours le jeton A du pool, le SOL le jeton B.
function swap(owner, p, input, output, amount, minOut) {
  return {
    program: DAMM,
    keys: [r(POOL_AUTHORITY), w(p.pool), w(input), w(output), w(p.tokenVault), w(p.solVault), r(p.mint), r(WSOL), r(owner, true), r(p.program), r(TOKEN), r(DAMM), r(EVENT_AUTHORITY), r(DAMM)],
    data: Buffer.concat([SWAP, u64le(amount), u64le(minOut), Buffer.from([0])]),
  };
}

export function buyInstructions(owner, p, { lamports, minOut, priorityLamports, units = 140_000 }) {
  const tokens = ataOf(owner, p.mint, p.program), sol = ataOf(owner, WSOL, TOKEN);
  return [
    ...budget(units, priorityLamports),
    createAta(owner, tokens, p.mint, p.program),
    createAta(owner, sol, WSOL, TOKEN),
    { program: SYSTEM, keys: [w(owner, true), w(sol)], data: Buffer.concat([u32le(2), u64le(lamports)]) },
    { program: TOKEN, keys: [w(sol)], data: Buffer.from([17]) }, // syncNative
    swap(owner, p, sol, tokens, lamports, minOut),
    closeAccount(owner, sol, TOKEN),
  ];
}

export function sellInstructions(owner, p, { amount, minOut, priorityLamports, units = 110_000 }) {
  const tokens = ataOf(owner, p.mint, p.program), sol = ataOf(owner, WSOL, TOKEN);
  return [...budget(units, priorityLamports), createAta(owner, sol, WSOL, TOKEN), swap(owner, p, tokens, sol, amount, minOut), closeAccount(owner, sol, TOKEN)];
}

// Comptes de pourboire de Helius Sender (doc Helius, vérifiés sur la chaîne le 2026-12-13).
export const SENDER_TIP_ACCOUNTS = [
  '4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE', 'D2L6yPZ2FmmmTKPgzaMKdhu6EWZcTpLy1Vhx8uvZe7NZ', '9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbmnSta',
  '5VY91ws6B2hMmBFRsXkoAAdsPHBJwRfBht4DXox3xkwn', '2nyhqdwKcJZR2vcqCyrYsaPVdAnFoJjiksCXJ7hfEYgD', '2q5pghRs6arqVjRvT5gfgWfWcHWmw1ZuCzphgd5KfWGJ',
  'wyvPkWjVZz1M8fHQnMMCDTQDbkManefNNhweYk5WkcF', '3KCKozbAaF75qEU33jtzozcJ29yJuaLJTy2jFdzUY8bT', '4vieeGHPYPG2MmyPRcYjdiDmmhN3ww7hsFNap8pVN3Ey',
  '4TQLFNWK8AovT1gFvda5jfw2oJeRMKEmw7aH6MGBJ3or',
];

// Pourboire exigé par Helius Sender (virement de SOL vers un de ses comptes).
export const tipInstruction = (owner, to, lamports) => ({ program: SYSTEM, keys: [w(owner, true), w(to)], data: Buffer.concat([u32le(2), u64le(lamports)]) });

// Récupère la caution (~0,002 SOL) du compte de jetons une fois la position finie ; un reste sans valeur est brûlé.
export function cleanupInstructions(owner, p, { amount = 0n, priorityLamports = 5000, units = 30_000 }) {
  const tokens = ataOf(owner, p.mint, p.program);
  return [
    ...budget(units, priorityLamports),
    ...(BigInt(amount) > 0n ? [{ program: p.program, keys: [w(tokens), w(p.mint), r(owner, true)], data: Buffer.concat([Buffer.from([8]), u64le(amount)]) }] : []),
    closeAccount(owner, tokens, p.program),
  ];
}

// --- Message « legacy » et signature ---
const len = (n) => { const out = []; do { let b = n & 0x7f; n >>= 7; if (n) b |= 0x80; out.push(b); } while (n); return Buffer.from(out); };
export function compileMessage(payer, instructions, blockhash) {
  const metas = new Map([[payer, { signer: true, writable: true }]]);
  for (const ix of instructions) for (const k of [...ix.keys, r(ix.program)]) {
    const m = metas.get(k.key) ?? { signer: false, writable: false };
    metas.set(k.key, { signer: m.signer || k.signer, writable: m.writable || k.writable });
  }
  const rank = ([, m]) => (m.signer ? 0 : 2) + (m.writable ? 0 : 1);
  const keys = [...metas].sort((a, b) => rank(a) - rank(b)); // tri stable : le payeur reste premier
  const index = new Map(keys.map(([k], i) => [k, i]));
  const count = (f) => keys.filter(([, m]) => f(m)).length;
  return Buffer.concat([
    Buffer.from([count((m) => m.signer), count((m) => m.signer && !m.writable), count((m) => !m.signer && !m.writable)]),
    len(keys.length), ...keys.map(([k]) => unb58(k)),
    unb58(blockhash),
    len(instructions.length),
    ...instructions.flatMap((ix) => [Buffer.from([index.get(ix.program)]), len(ix.keys.length), Buffer.from(ix.keys.map((k) => index.get(k.key))), len(ix.data.length), ix.data]),
  ]);
}
export function signTransaction(wallet, instructions, blockhash) {
  const message = compileMessage(wallet.address, instructions, blockhash);
  const signature = wallet.sign(message);
  return { signature: b58(signature), base64: Buffer.concat([len(1), signature, message]).toString('base64') };
}
