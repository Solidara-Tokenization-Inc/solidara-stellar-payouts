// Fee sponsoring for passkey wallets. Smart accounts are contracts and cannot
// pay their own fees, so Smart Account Kit posts `{ func, auth }` (a host
// function plus its signed authorization entries) to a relayer. This one wraps
// it in a transaction paid by a dedicated fee account that holds no roles and
// no tokens, and only for:
//   - `claim` on this demo's payouts contract, and
//   - deploying a smart account from an accepted account wasm hash.
// Every authorization entry must be an address credential the wallet signed:
// source-account credentials (which the fee payer's own signature would
// satisfy) are refused, simulation may not add or change entries, and the fee
// is capped. Set RELAYER_FORWARD_URL to forward to another relayer instead
// (e.g. SDF's public testnet proxy) after the same checks.

import { Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { Chain } from "./stellar.ts";

export type RelayPolicy = {
  /** contract id → functions that may be sponsored */
  calls: Record<string, string[]>;
  accountWasmHashes: string[];
  /** largest total fee, in stroops, the sponsor will pay for one transaction */
  maxFeeStroops: number;
};
export type RelayResult =
  | { success: true; data: { hash: string; status: string } }
  | { success: false; error: string; status: number };

/** Why `func` with `auth` is not sponsorable, or null when it is. */
export function refuseReason(func: xdr.HostFunction, auth: xdr.SorobanAuthorizationEntry[], policy: RelayPolicy): string | null {
  for (const a of auth) {
    // 1 = address, 2 = address v2 (smart accounts). 0 = source account, which the
    // fee payer's own signature would satisfy: never sponsored.
    const t = a.toXdrObject().credentials.type as number;
    if (t !== 1 && t !== 2) return "only wallet-signed (address) authorizations are sponsored";
  }
  const w = func.toXdrObject();
  if (w.type === 0) {
    const target = w.invokeContract.contractAddress;
    if (target.type !== 1) return "target is not a contract";
    const id = StrKey.encodeContract(Buffer.from(target.contractId as Uint8Array));
    const name = w.invokeContract.functionName as unknown as { bytes?: Uint8Array } | Uint8Array | string;
    const fn = typeof name === "string" ? name
      : name instanceof Uint8Array ? Buffer.from(name).toString("utf8")
      : Buffer.from(name.bytes ?? []).toString("utf8");
    if (!(policy.calls[id] ?? []).includes(fn)) return `${fn} on ${id} is not sponsored`;
    if (auth.length === 0) return "a sponsored call must carry the wallet's signed authorization";
    return null;
  }
  if (w.type === 1 || w.type === 3) {
    const exe = w.type === 1 ? w.createContract.executable : w.createContractV2.executable;
    if (exe.type !== 0) return "only wasm contracts";
    const hash = Buffer.from(exe.wasmHash as Uint8Array).toString("hex");
    return policy.accountWasmHashes.includes(hash) ? null : `wasm ${hash} is not a smart account build`;
  }
  return "uploading wasm is not sponsored";
}

/** A signature that expires before the transaction can land would pass
 * simulation, then fail on-chain at the sponsor's expense, over and over. */
export function expiresTooSoon(auth: xdr.SorobanAuthorizationEntry[], latestLedger: number, margin = 10): string | null {
  for (const a of auth) {
    const c = a.toXdrObject().credentials as { address?: { signatureExpirationLedger: number }; addressV2?: { signatureExpirationLedger: number } };
    const exp = (c.address ?? c.addressV2)?.signatureExpirationLedger ?? 0;
    if (exp < latestLedger + margin) return "signature expires too soon; sign again";
  }
  return null;
}

const sameAuth = (a: xdr.SorobanAuthorizationEntry[], b: xdr.SorobanAuthorizationEntry[]) => {
  const enc = (l: xdr.SorobanAuthorizationEntry[]) => l.map((x) => x.toXDR("base64")).sort().join("|");
  return enc(a) === enc(b);
};

export async function relay(fee: Chain, policy: RelayPolicy, body: unknown): Promise<RelayResult> {
  const b = (body ?? {}) as { func?: string; auth?: unknown };
  if ((body as { xdr?: string })?.xdr) return { success: false, status: 400, error: "send { func, auth }; envelopes are not sponsored" };
  if (typeof b.func !== "string") return { success: false, status: 400, error: "missing func" };
  if (b.auth !== undefined && !(Array.isArray(b.auth) && b.auth.every((x) => typeof x === "string") && b.auth.length <= 8)) {
    return { success: false, status: 400, error: "auth must be a list of base64 entries" };
  }
  const authB64 = (b.auth as string[] | undefined) ?? [];

  let func: xdr.HostFunction;
  let auth: xdr.SorobanAuthorizationEntry[];
  try {
    func = xdr.HostFunction.fromXDR(b.func, "base64");
    auth = authB64.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));
  } catch {
    return { success: false, status: 400, error: "malformed func or auth" };
  }
  let why = refuseReason(func, auth, policy);
  if (!why && auth.length) why = expiresTooSoon(auth, (await fee.server.getLatestLedger()).sequence);
  if (why) {
    if (process.env.RELAY_DEBUG) console.log("refused:", why, JSON.stringify(auth.map((a) => a.toXdrObject()), (_k, v) => typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v).slice(0, 3000));
    return { success: false, status: 403, error: why };
  }

  const forward = process.env.RELAYER_FORWARD_URL;
  if (forward) {
    const res = await fetch(forward, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ func: b.func, auth: authB64 }),
    });
    const json = (await res.json().catch(() => ({}))) as RelayResult;
    return res.ok ? json : { success: false, status: res.status, error: "forward relayer refused" };
  }

  try {
    const out = await fee.serial(async () => {
      const source = await fee.server.getAccount(fee.admin.publicKey());
      const tx = new TransactionBuilder(source, { fee: "100000", networkPassphrase: fee.net.passphrase })
        .addOperation(Operation.invokeHostFunction({ func, auth }))
        .setTimeout(60)
        .build();
      // Simulation runs the wallet's __check_auth against the passkey
      // signatures in `auth`, and keeps those entries when assembling.
      const prepared = await fee.server.prepareTransaction(tx);
      const op = prepared.operations[0] as Operation.InvokeHostFunction;
      if (!sameAuth(op.auth ?? [], auth)) throw new Error("simulation changed the authorizations");
      if (Number(prepared.fee) > policy.maxFeeStroops) throw new Error(`fee ${prepared.fee} stroops is over the sponsor's cap`);
      prepared.sign(fee.admin);
      return fee.send(prepared);
    });
    return { success: true, data: { hash: out.hash, status: "SUCCESS" } };
  } catch (e) {
    return { success: false, status: 422, error: e instanceof Error ? e.message : "submission failed" };
  }
}
