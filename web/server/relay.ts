// Fee sponsoring for passkey wallets. Smart accounts are contracts and cannot
// pay their own fees, so Smart Account Kit posts `{ func, auth }` (a host
// function plus its signed authorization entries) to a relayer. This one wraps
// it in a transaction paid by the demo's own testnet account, but only for:
//   - calls into this demo's contracts (payouts, the RWA token), and
//   - deploying a smart account from an accepted account wasm hash.
// Anything else is refused, so the sponsor key cannot be drained by arbitrary
// transactions. Set RELAYER_FORWARD_URL to forward to another relayer instead
// (e.g. SDF's public testnet proxy) after the same checks.

import { Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { Chain } from "./stellar.ts";

export type RelayPolicy = { contracts: string[]; accountWasmHashes: string[] };
export type RelayResult =
  | { success: true; data: { hash: string; status: string } }
  | { success: false; error: string; status: number };

/** Why `func` is not sponsorable, or null when it is. */
export function refuseReason(func: xdr.HostFunction, policy: RelayPolicy): string | null {
  const w = func.toXdrObject();
  if (w.type === 0) {
    const target = w.invokeContract.contractAddress;
    if (target.type !== 1) return "target is not a contract";
    const id = StrKey.encodeContract(Buffer.from(target.contractId as Uint8Array));
    return policy.contracts.includes(id) ? null : `contract ${id} is not part of this demo`;
  }
  if (w.type === 1 || w.type === 3) {
    const exe = w.type === 1 ? w.createContract.executable : w.createContractV2.executable;
    if (exe.type !== 0) return "only wasm contracts";
    const hash = Buffer.from(exe.wasmHash as Uint8Array).toString("hex");
    return policy.accountWasmHashes.includes(hash) ? null : `wasm ${hash} is not a smart account build`;
  }
  return "uploading wasm is not sponsored";
}

export async function relay(chain: Chain, policy: RelayPolicy, body: unknown): Promise<RelayResult> {
  const b = (body ?? {}) as { func?: string; auth?: string[]; xdr?: string };
  if (b.xdr) return { success: false, status: 400, error: "send { func, auth }; envelopes are not sponsored" };
  if (typeof b.func !== "string") return { success: false, status: 400, error: "missing func" };

  let func: xdr.HostFunction;
  let auth: xdr.SorobanAuthorizationEntry[];
  try {
    func = xdr.HostFunction.fromXDR(b.func, "base64");
    auth = (b.auth ?? []).map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));
  } catch {
    return { success: false, status: 400, error: "malformed func or auth" };
  }
  const why = refuseReason(func, policy);
  if (why) return { success: false, status: 403, error: why };

  const forward = process.env.RELAYER_FORWARD_URL;
  if (forward) {
    const res = await fetch(forward, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ func: b.func, auth: b.auth ?? [] }),
    });
    const json = (await res.json().catch(() => ({}))) as RelayResult;
    return res.ok ? json : { success: false, status: res.status, error: "forward relayer refused" };
  }

  try {
    const out = await chain.serial(async () => {
      const source = await chain.server.getAccount(chain.admin.publicKey());
      const tx = new TransactionBuilder(source, { fee: "100000", networkPassphrase: chain.net.passphrase })
        .addOperation(Operation.invokeHostFunction({ func, auth }))
        .setTimeout(60)
        .build();
      // Simulation runs the wallet's __check_auth against the passkey
      // signatures in `auth`, and keeps those entries when assembling.
      const prepared = await chain.server.prepareTransaction(tx);
      prepared.sign(chain.admin);
      return chain.send(prepared);
    });
    return { success: true, data: { hash: out.hash, status: "SUCCESS" } };
  } catch (e) {
    return { success: false, status: 422, error: e instanceof Error ? e.message : "submission failed" };
  }
}
