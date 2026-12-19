// Solidara Payouts demo server (testnet only).
//   GET  /api/config              public settings for the browser (contract IDs, network, passkey kit)
//   GET  /api/state?account=…     the offering, its payout rounds, and one holder's position
//   POST /api/send                fee relayer for passkey wallets (see relay.ts)
//   POST /api/onboard             demo KYC stand-in: verify a passkey wallet and give it 100 HSD
//   POST /api/issuer/deposit      demo issuer console: pay a rent round from the issuer's TUSDC
//   POST /api/issuer/freeze       demo issuer console: freeze or unfreeze a holder
//   POST /api/issuer/push         demo issuer console: pay holders without waiting for claims
// Everything else is served from ./dist (the built web app).

import { createHash } from "node:crypto";
import { readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { signClaim } from "./claims.ts";
import { relay } from "./relay.ts";
import { Chain, addr, bool, bytes, i128, residenceProfile, str, u32, vecOf } from "./stellar.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const D = 10_000_000n; // 7 decimals for both HSD and TUSDC
const US = 840;

// ---- configuration ----
const dep = JSON.parse(readFileSync(join(ROOT, "deployments/testnet.json"), "utf8"));
const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing ${k}: run scripts/write-web-env.sh, then source web/.env`);
  return v;
};
const RPC_URL = env("STELLAR_RPC_URL", "https://soroban-testnet.stellar.org");
const PASSPHRASE = env("STELLAR_NETWORK_PASSPHRASE", "Test SDF Network ; September 2015");
const ADMIN = Keypair.fromSecret(env("SP_ADMIN_SECRET"));
const CLAIM_SEED = env("SP_CLAIM_KEY_HEX");
const PORT = Number(env("PORT", "8799"));

// Smart Account Kit testnet defaults (stellar/smart-account-kit demo/.env.example).
const ACCOUNT_WASM_HASH = env("ACCOUNT_WASM_HASH", "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1");
const WEBAUTHN_VERIFIER = env("WEBAUTHN_VERIFIER_ADDRESS", "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F");
const NATIVE_TOKEN = env("NATIVE_TOKEN_CONTRACT", "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");

if (ADMIN.publicKey() !== dep.admin) throw new Error("SP_ADMIN_SECRET is not the deployment's admin");

const identityWasm = join(ROOT, "target/wasm32v1-none/release/rwa_identity_example.wasm");
const IDENTITY_WASM_HASH = existsSync(identityWasm)
  ? createHash("sha256").update(readFileSync(identityWasm)).digest("hex")
  : "bdabdd228716a19cc2dfd0bda283c39f0979b0bf9041d28c6a86baf4e2baf768";

const chain = new Chain({ rpcUrl: RPC_URL, passphrase: PASSPHRASE }, ADMIN);
const PAYOUTS: string = dep.payouts;
const TOKEN: string = dep.token.address;
const TUSDC: string = dep.payoutAsset.address;

// ---- reads ----
type Round = { amount: bigint; eligible_supply: bigint; from: string; memo: string; timestamp: bigint };

async function offering() {
  const [book, supply, name, symbol] = await Promise.all([
    chain.read<Record<string, unknown>>(PAYOUTS, "book", addr(TOKEN)),
    chain.read<bigint>(TOKEN, "total_supply"),
    chain.read<string>(TOKEN, "name"),
    chain.read<string>(TOKEN, "symbol"),
  ]);
  const n = Number((book?.rounds as number) ?? 0);
  const rounds = await Promise.all(
    Array.from({ length: n }, (_, i) => chain.read<Round>(PAYOUTS, "round", addr(TOKEN), u32(i + 1))),
  );
  return { name, symbol, totalSupply: supply, book, rounds: rounds.map((r, i) => ({ n: i + 1, ...r })) };
}

/** Whether the token's identity verifier accepts `account` (independent of freezes). */
async function isVerified(account: string): Promise<boolean> {
  const NO = Symbol("no");
  return (await chain.tryRead<unknown>(dep.identityVerifier, "verify_identity", NO, addr(account))) !== NO;
}

async function position(account: string) {
  const a = addr(account);
  const [units, claimable, canClaim, frozen, cash, holder, verified] = await Promise.all([
    chain.read<bigint>(TOKEN, "balance", a),
    chain.read<bigint>(PAYOUTS, "claimable", addr(TOKEN), a),
    chain.read<boolean>(PAYOUTS, "can_claim", addr(TOKEN), a),
    chain.read<boolean>(TOKEN, "is_frozen", a),
    chain.tryRead<bigint>(TUSDC, "balance", 0n, a),
    chain.read<Record<string, unknown>>(PAYOUTS, "holder", addr(TOKEN), a),
    isVerified(account),
  ]);
  return { account, units, claimable, canClaim, frozen, verified, cash, excluded: Boolean(holder?.excluded) };
}

// ---- holders the issuer console lists: the scenario's accounts plus every onboarded passkey wallet ----
const HOLDERS_FILE = resolve(import.meta.dirname, "../.data/holders.json");
const holders: { account: string; label: string }[] = [
  { account: dep.accounts.alice, label: "alice (CLI demo)" },
  { account: dep.accounts.bob, label: "bob (CLI demo)" },
  { account: dep.accounts.treasury, label: "treasury" },
  ...(existsSync(HOLDERS_FILE) ? JSON.parse(readFileSync(HOLDERS_FILE, "utf8")) : []),
];
function rememberHolder(account: string) {
  if (holders.some((h) => h.account === account)) return;
  holders.push({ account, label: "passkey wallet" });
  mkdirSync(resolve(HOLDERS_FILE, ".."), { recursive: true });
  writeFileSync(HOLDERS_FILE, JSON.stringify(holders.filter((h) => h.label === "passkey wallet"), null, 2));
}

// ---- onboarding (demo stand-in for KYC) ----
const onboarding = new Map<string, Promise<unknown>>();

async function isOurSmartAccount(account: string): Promise<boolean> {
  try {
    const inst = await chain.server.getContractWasmByContractId(account);
    return createHash("sha256").update(inst).digest("hex") === ACCOUNT_WASM_HASH;
  } catch {
    return false;
  }
}

async function onboard(account: string) {
  const units = await chain.read<bigint>(TOKEN, "balance", addr(account));
  const verified = await isVerified(account);
  const steps: { step: string; hash: string }[] = [];
  if (!verified) {
    // The platform keeps the investor's on-chain identity, like an ERC-3643 agent.
    const dep1 = await chain.deploy(IDENTITY_WASM_HASH, [addr(ADMIN.publicKey())]);
    const identity = dep1.value as string;
    steps.push({ step: "identity", hash: dep1.hash });
    for (const topic of [1, 2]) {
      const c = signClaim({ seedHex: CLAIM_SEED, passphrase: PASSPHRASE, claimIssuer: dep.claimIssuer, identity, topic });
      const r = await chain.invoke(identity, "add_claim", u32(topic), u32(101), addr(dep.claimIssuer),
        bytes(c.signature), bytes(c.data), str(`https://solidara.live/claims/testnet/demo/${topic}`));
      steps.push({ step: topic === 1 ? "kyc-claim" : "aml-claim", hash: r.hash });
    }
    const r = await chain.invoke(dep.identityRegistry, "add_identity", addr(account), addr(identity),
      vecOf([residenceProfile(US)]), addr(ADMIN.publicKey()));
    steps.push({ step: "registry", hash: r.hash });
  }
  if (units === 0n) {
    const r = await chain.invoke(TOKEN, "mint", addr(account), i128(100n * D), addr(ADMIN.publicKey()));
    steps.push({ step: "mint-100-HSD", hash: r.hash });
  }
  rememberHolder(account);
  return { account, steps };
}

// ---- http ----
const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 256 * 1024) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

const isAccount = (a: unknown): a is string =>
  typeof a === "string" && (StrKey.isValidContract(a) || StrKey.isValidEd25519PublicKey(a));

const routes: Record<string, (req: IncomingMessage, url: URL) => Promise<[number, unknown]>> = {
  "GET /api/config": async () => [200, {
    network: "testnet", rpcUrl: RPC_URL, passphrase: PASSPHRASE, explorer: dep.explorer,
    payouts: PAYOUTS, token: dep.token, payoutAsset: dep.payoutAsset, admin: dep.admin,
    accounts: dep.accounts, transactions: dep.transactions,
    passkeys: { accountWasmHash: ACCOUNT_WASM_HASH, webauthnVerifier: WEBAUTHN_VERIFIER, nativeToken: NATIVE_TOKEN, relayerUrl: "/api/send" },
  }],
  "GET /api/state": async (_req, url) => {
    const account = url.searchParams.get("account");
    const off = await offering();
    if (account && !isAccount(account)) return [400, { error: "bad account" }];
    return [200, { offering: off, position: account ? await position(account) : null }];
  },
  "GET /api/holders": async () => [200, {
    holders: await Promise.all(holders.slice(-20).map(async (h) => ({ ...h, ...(await position(h.account)) }))),
  }],
  "POST /api/send": async (req) => {
    const r = await relay(chain, { contracts: [PAYOUTS, TOKEN], accountWasmHashes: [ACCOUNT_WASM_HASH] }, await readBody(req));
    return [r.success ? 200 : r.status, r];
  },
  "POST /api/onboard": async (req) => {
    const { account } = await readBody(req);
    if (typeof account !== "string" || !StrKey.isValidContract(account)) return [400, { error: "send a passkey wallet (C…) address" }];
    if (!(await isOurSmartAccount(account))) return [403, { error: "not a Smart Account Kit wallet" }];
    let p = onboarding.get(account);
    if (!p) {
      p = onboard(account).finally(() => onboarding.delete(account));
      onboarding.set(account, p);
    }
    return [200, await p];
  },
  "POST /api/issuer/deposit": async (req) => {
    const { amount, memo } = await readBody(req);
    const whole = Number(amount);
    if (!Number.isInteger(whole) || whole < 1 || whole > 5000) return [400, { error: "amount: 1 to 5,000 TUSDC" }];
    const m = typeof memo === "string" && memo.trim() ? memo.trim().slice(0, 64) : "Rent";
    const r = await chain.invoke(PAYOUTS, "deposit", addr(TOKEN), addr(ADMIN.publicKey()), i128(BigInt(whole) * D), str(m));
    return [200, { round: r.value, hash: r.hash }];
  },
  "POST /api/issuer/freeze": async (req) => {
    const { account, frozen } = await readBody(req);
    if (!isAccount(account)) return [400, { error: "bad account" }];
    const r = await chain.invoke(TOKEN, "set_address_frozen", addr(account), bool(frozen === true), addr(ADMIN.publicKey()));
    return [200, { hash: r.hash }];
  },
  "POST /api/issuer/push": async (req) => {
    const { accounts } = await readBody(req);
    const list = Array.isArray(accounts) ? accounts.filter(isAccount).slice(0, 20) : [];
    if (!list.length) return [400, { error: "accounts: one to twenty addresses" }];
    const r = await chain.invoke(PAYOUTS, "push", addr(TOKEN), vecOf(list.map(addr)), addr(ADMIN.publicKey()));
    return [200, { paid: r.value, hash: r.hash }];
  },
};

const DIST = resolve(import.meta.dirname, "../dist");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".jpg": "image/jpeg", ".webp": "image/webp", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json",
};

function serveStatic(url: URL, res: ServerResponse) {
  const rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
  let file = resolve(DIST, rel);
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, "index.html");
  if (!existsSync(file)) return json(res, 404, { error: "web app not built: npm run build" });
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}

export { onboard, offering, position, routes };

export const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const route = routes[`${req.method} ${url.pathname}`];
  if (!route) return url.pathname.startsWith("/api/") ? json(res, 404, { error: "no such route" }) : serveStatic(url, res);
  try {
    const [status, body] = await route(req, url);
    json(res, status, body);
  } catch (e) {
    console.error(req.method, url.pathname, e);
    json(res, 422, { success: false, error: e instanceof Error ? e.message : "failed" });
  }
});
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) server.listen(PORT, () => console.log(`Solidara Payouts demo on http://localhost:${PORT} (testnet, payouts ${PAYOUTS})`));
