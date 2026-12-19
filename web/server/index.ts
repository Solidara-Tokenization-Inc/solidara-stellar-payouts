// Solidara Payouts demo server (testnet only).
//   GET  /api/config              public settings for the browser (contract IDs, network, passkey kit)
//   GET  /api/state?account=…     the offering, its payout rounds, and one holder's position
//   POST /api/send                fee relayer for passkey wallets (see relay.ts)
//   POST /api/onboard             demo KYC stand-in: verify a passkey wallet and give it 100 HSD
//   POST /api/issuer/deposit      demo issuer console: pay a rent round from the issuer's TUSDC
//   POST /api/issuer/freeze       demo issuer console: freeze or unfreeze a holder
//   POST /api/issuer/push         demo issuer console: pay holders without waiting for claims
// Everything else is served from ./dist (the built web app).

import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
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
// The relayer pays fees from its own account, which holds no roles and no tokens.
const FEE = Keypair.fromSecret(env("SP_FEE_SECRET"));
// Optional: lets the issuer console be used from another machine (send it as X-Demo-Code).
const ISSUER_DEMO_CODE = process.env.ISSUER_DEMO_CODE ?? "";
if (ISSUER_DEMO_CODE && ISSUER_DEMO_CODE.length < 22) throw new Error("ISSUER_DEMO_CODE must be at least 22 characters (about 128 bits), e.g. openssl rand -base64 24");
// Listen on this machine only unless HOST is set (for example behind a reverse proxy).
const HOST = process.env.HOST ?? "127.0.0.1";
// Opt-in: let a browser on this machine use the issuer console without the code.
// Leave it off whenever a reverse proxy fronts this server.
const ISSUER_LOCAL = process.env.ISSUER_LOCAL === "1";
const CLAIM_SEED = env("SP_CLAIM_KEY_HEX");
const PORT = Number(env("PORT", "8799"));

// Smart Account Kit testnet defaults (stellar/smart-account-kit demo/.env.example).
const ACCOUNT_WASM_HASH = env("ACCOUNT_WASM_HASH", "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1");
const WEBAUTHN_VERIFIER = env("WEBAUTHN_VERIFIER_ADDRESS", "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F");
const NATIVE_TOKEN = env("NATIVE_TOKEN_CONTRACT", "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");

if (ADMIN.publicKey() !== dep.admin) throw new Error("SP_ADMIN_SECRET is not the deployment's admin");
if (FEE.publicKey() === ADMIN.publicKey()) throw new Error("SP_FEE_SECRET must not be the admin key");

const identityWasm = join(ROOT, "target/wasm32v1-none/release/rwa_identity_example.wasm");
const IDENTITY_WASM_HASH = existsSync(identityWasm)
  ? createHash("sha256").update(readFileSync(identityWasm)).digest("hex")
  : "bdabdd228716a19cc2dfd0bda283c39f0979b0bf9041d28c6a86baf4e2baf768";

const chain = new Chain({ rpcUrl: RPC_URL, passphrase: PASSPHRASE }, ADMIN);
const feeChain = new Chain({ rpcUrl: RPC_URL, passphrase: PASSPHRASE }, FEE);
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
  const first = Math.max(1, n - 11); // the latest 12 rounds
  const rounds = await Promise.all(
    Array.from({ length: n - first + 1 }, (_, i) => chain.read<Round>(PAYOUTS, "round", addr(TOKEN), u32(first + i))),
  );
  return { name, symbol, totalSupply: supply, book, rounds: rounds.map((r, i) => ({ n: first + i, ...r })) };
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
const ONBOARDED_FILE = resolve(import.meta.dirname, "../.data/onboarded.json");
const onboarded = new Set<string>(existsSync(ONBOARDED_FILE) ? JSON.parse(readFileSync(ONBOARDED_FILE, "utf8")) : []);

async function isOurSmartAccount(account: string): Promise<boolean> {
  try {
    const inst = await chain.server.getContractWasmByContractId(account);
    return createHash("sha256").update(inst).digest("hex") === ACCOUNT_WASM_HASH;
  } catch {
    return false;
  }
}

async function onboard(account: string) {
  // Each wallet is onboarded once, ever: moving the units out does not earn more.
  if (onboarded.has(account)) return { account, steps: [] as { step: string; hash: string }[] };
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
  onboarded.add(account);
  mkdirSync(resolve(ONBOARDED_FILE, ".."), { recursive: true });
  writeFileSync(ONBOARDED_FILE, JSON.stringify([...onboarded]));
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
    const r = await relay(feeChain, {
      calls: { [PAYOUTS]: ["claim"] },
      accountWasmHashes: [ACCOUNT_WASM_HASH],
      maxFeeStroops: 20_000_000, // 2 XLM
    }, await readBody(req));
    return [r.success ? 200 : r.status, r.success ? r : { ...r, error: publicError(new Error(r.error)) }];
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
  if (!file.startsWith(DIST + sep) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, "index.html");
  if (!existsSync(file)) return json(res, 404, { error: "web app not built: npm run build" });
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}

export { onboard, offering, position, routes };

// ---- abuse limits (a demo can be reachable from the internet) ----
const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
const fromLoopback = (req: IncomingMessage) => LOOPBACK.includes(req.socket.remoteAddress ?? "");
/** The client's address. Forwarding headers are only believed from a proxy on this machine, right-most entry first.
 * IPv6 addresses count per /64, so one host cannot rotate through its own block. */
const clientIp = (req: IncomingMessage) => {
  let ip = req.socket.remoteAddress || "?";
  if (fromLoopback(req)) {
    const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const fwd = String(req.headers["cf-connecting-ip"] ?? "") || xff[xff.length - 1];
    if (fwd) ip = fwd;
  }
  if (ip.includes(":") && !ip.startsWith("::ffff:")) ip = ipv6Prefix64(ip);
  return ip;
};
/** "2001:db8::1:2:3:4" → "2001:0db8:0000:0000::/64" (expands :: first). */
function ipv6Prefix64(ip: string): string {
  const [head, tail = ""] = ip.toLowerCase().split("%")[0].split("::");
  const h = head ? head.split(":") : [];
  const t = ip.includes("::") ? (tail ? tail.split(":") : []) : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":") + "::/64";
}
const PROXY_HEADERS = ["cf-connecting-ip", "x-forwarded-for", "forwarded", "x-real-ip", "via", "x-forwarded-host", "x-forwarded-proto"];
/** A browser on this machine talking to this server directly: ISSUER_LOCAL=1, bound to
 * loopback, a loopback socket, a local Host, no proxy headers, and a matching Origin
 * (a browser sends one; curl through a proxy or a Host-rewriting proxy does not match). */
const isLocal = (req: IncomingMessage) =>
  ISSUER_LOCAL && LOOPBACK.includes(HOST) && fromLoopback(req) && PROXY_HEADERS.every((h) => !req.headers[h]) &&
  /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(String(req.headers.host ?? "")) &&
  !!req.headers.origin && sameOrigin(req);
/** Origin must be absent or this same local origin (blocks other sites' pages posting to localhost). */
const sameOrigin = (req: IncomingMessage) => {
  const o = req.headers.origin;
  return !o || new RegExp(`^https?://${String(req.headers.host ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).test(o);
};
const hits = new Map<string, number[]>();
function limited(bucket: string, ip: string, max: number, windowMs: number): boolean {
  const key = `${bucket}:${ip}`, now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length <= max) recent.push(now); // over the limit: refuse without growing
  hits.delete(key);
  hits.set(key, recent);
  // Evict the oldest keys instead of resetting every limit at once.
  while (hits.size > 10_000) hits.delete(hits.keys().next().value as string);
  return recent.length > max;
}
/** Server-wide hourly caps, whatever addresses requests come from. Kept apart from the per-address map so eviction never resets them. */
const GLOBAL: Record<string, number> = { send: 600, onboard: 60, issuer: 300, "bad-code": 50 };
const globalHits = new Map<string, number[]>();
function globalLimited(bucket: string): boolean {
  const now = Date.now();
  const recent = (globalHits.get(bucket) ?? []).filter((t) => now - t < 60 * 60_000);
  if (recent.length <= (GLOBAL[bucket] ?? 1000)) recent.push(now);
  globalHits.set(bucket, recent);
  return recent.length > (GLOBAL[bucket] ?? 1000);
}
const LIMITS: Record<string, [string, number, number]> = {
  "POST /api/send": ["send", 30, 10 * 60_000],
  "POST /api/onboard": ["onboard", 4, 60 * 60_000],
  "POST /api/issuer/deposit": ["issuer", 30, 10 * 60_000],
  "POST /api/issuer/freeze": ["issuer", 30, 10 * 60_000],
  "POST /api/issuer/push": ["issuer", 30, 10 * 60_000],
};
/** Hides anything URL-shaped (an RPC URL may carry an API key) from client-facing errors. */
const publicError = (e: unknown) => (e instanceof Error ? e.message : "failed").replace(/https?:\/\/\S+/g, "<url>").slice(0, 300);

export const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const name = `${req.method} ${url.pathname}`;
    const route = routes[name];
    if (!route) return url.pathname.startsWith("/api/") ? json(res, 404, { error: "no such route" }) : serveStatic(url, res);
    if (req.method === "POST") {
      // JSON only (a cross-site form or no-cors fetch cannot send it), from this origin.
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json") || !sameOrigin(req)) {
        return json(res, 415, { success: false, error: "send JSON from this site" });
      }
    }
    if (url.pathname.startsWith("/api/issuer/") && !isLocal(req)) {
      const code = String(req.headers["x-demo-code"] ?? "");
      const ok = ISSUER_DEMO_CODE !== "" && code.length === ISSUER_DEMO_CODE.length &&
        timingSafeEqual(Buffer.from(code), Buffer.from(ISSUER_DEMO_CODE));
      if (!ok) {
        if (limited("bad-code", clientIp(req), 10, 60 * 60_000) || globalLimited("bad-code")) {
          return json(res, 429, { error: "Too many wrong codes. Try again later." });
        }
        return json(res, 401, { error: "The issuer console works on this machine only, or with the demo code." });
      }
    }
    const lim = LIMITS[name];
    if (lim && (limited(lim[0], clientIp(req), lim[1], lim[2]) || globalLimited(lim[0]))) {
      return json(res, 429, { success: false, error: "Too many requests. Try again in a few minutes." });
    }
    if (req.method === "POST" && (chain.pending > 25 || feeChain.pending > 25)) return json(res, 503, { success: false, error: "Busy. Try again in a minute." });
    const [status, body] = await route(req, url);
    json(res, status, body);
  } catch (e) {
    console.error(req.method, req.url, e);
    if (!res.headersSent) json(res, 422, { success: false, error: publicError(e) });
  }
});
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) server.listen(PORT, HOST, () => console.log(`Solidara Payouts demo on http://localhost:${PORT} (testnet, payouts ${PAYOUTS}, listening on ${HOST})`));
