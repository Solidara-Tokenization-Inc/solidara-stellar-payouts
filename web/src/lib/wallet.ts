// Passkey wallets with Smart Account Kit: each investor's wallet is an
// OpenZeppelin smart account on Stellar, unlocked by a WebAuthn passkey
// (Face ID, Touch ID, a fingerprint). Transactions go to the demo server's
// /api/send, which pays the network fee.

import { contract } from "@stellar/stellar-sdk";
import { IndexedDBStorage, SmartAccountKit } from "smart-account-kit";
import type { Config } from "./api";

let kit: SmartAccountKit | null = null;

export function getKit(cfg: Config): SmartAccountKit {
  if (!kit) {
    kit = new SmartAccountKit({
      rpcUrl: cfg.rpcUrl,
      networkPassphrase: cfg.passphrase,
      accountWasmHash: cfg.passkeys.accountWasmHash,
      webauthnVerifierAddress: cfg.passkeys.webauthnVerifier,
      relayerUrl: cfg.passkeys.relayerUrl,
      storage: new IndexedDBStorage(),
      rpName: "Solidara Payouts",
      timeoutInSeconds: 30,
    });
  }
  return kit;
}

/** True when the person closed or cancelled the browser's passkey prompt. */
export function dismissed(err: unknown): boolean {
  const e = err as { name?: string; message?: string; cause?: { name?: string } } | null;
  const name = e?.name ?? e?.cause?.name ?? "";
  return name === "NotAllowedError" || name === "AbortError" || /not allowed|cancel|timed out/i.test(e?.message ?? "");
}

/** Reconnects a wallet used before on this browser, without a prompt. */
export async function restore(cfg: Config): Promise<string | null> {
  try {
    return (await getKit(cfg).connectWallet())?.contractId ?? null;
  } catch {
    return null;
  }
}

/** Makes a passkey and deploys its wallet on Stellar. Returns the wallet (C…) address. */
export async function createPasskeyWallet(cfg: Config): Promise<string> {
  // The kit builds the WebAuthn user ID from this name plus ~34 characters of
  // timestamp and randomness, and WebAuthn caps the ID at 64 bytes: keep it short.
  const r = await getKit(cfg).createWallet("Solidara Payouts", "Solidara investor", { autoSubmit: true });
  if (r.submitResult && !r.submitResult.success) throw r.submitResult.error;
  return r.contractId;
}

/** Signs in with a passkey made earlier, on this or another device. */
export async function signInWithPasskey(cfg: Config): Promise<string | null> {
  return (await getKit(cfg).connectWallet({ prompt: true }))?.contractId ?? null;
}

export async function signOut(cfg: Config) {
  await getKit(cfg).disconnect();
}

/** Claims the holder's payout; the passkey approves it. Returns the tx hash. */
export async function claim(cfg: Config, holder: string): Promise<string> {
  const client = await contract.Client.from({
    contractId: cfg.payouts,
    rpcUrl: cfg.rpcUrl,
    networkPassphrase: cfg.passphrase,
    // Only the simulation source; the wallet's passkey signs the call itself
    // and the relayer pays the fee.
    publicKey: cfg.admin,
  });
  const tx = await (client as unknown as {
    claim: (a: { token: string; holder: string }) => Promise<contract.AssembledTransaction<bigint>>;
  }).claim({ token: cfg.token.address, holder });
  const res = await getKit(cfg).signAndSubmit(tx);
  if (!res.success) throw res.error;
  return res.hash;
}
