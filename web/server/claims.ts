// Ed25519 identity claims for the OpenZeppelin claim issuer (scheme 101).
// A port of vendor/oz-rwa-sign-claim, which mirrors build_claim_message in
// stellar-tokens' claim_issuer storage:
//   message = 0x01 || sha256(passphrase) || xdr(issuer) || xdr(identity)
//             || topic (u32 BE) || nonce (u32 BE) || data
//   data    = created_at (u64 BE) || valid_until (u64 BE)
//   sig     = public_key (32) || ed25519(message) (64)

import { createHash } from "node:crypto";
import { Address, Keypair } from "@stellar/stellar-sdk";

export type SignedClaim = { data: Buffer; signature: Buffer; publicKey: Buffer };

export function signClaim(opts: {
  seedHex: string;
  passphrase: string;
  claimIssuer: string;
  identity: string;
  topic: number;
  nonce?: number;
  validForDays?: number;
  now?: number; // unix seconds, for tests
}): SignedClaim {
  const kp = Keypair.fromRawEd25519Seed(Buffer.from(opts.seedHex, "hex"));
  const createdAt = BigInt(opts.now ?? Math.floor(Date.now() / 1000));
  const validUntil = createdAt + BigInt((opts.validForDays ?? 365) * 86400);

  const data = Buffer.alloc(16);
  data.writeBigUInt64BE(createdAt, 0);
  data.writeBigUInt64BE(validUntil, 8);

  const u32be = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const message = Buffer.concat([
    Buffer.from([0x01]),
    createHash("sha256").update(opts.passphrase).digest(),
    Address.fromString(opts.claimIssuer).toScVal().toXDR(),
    Address.fromString(opts.identity).toScVal().toXDR(),
    u32be(opts.topic),
    u32be(opts.nonce ?? 0),
    data,
  ]);
  const publicKey = Buffer.from(kp.rawPublicKey());
  return { data, signature: Buffer.concat([publicKey, Buffer.from(kp.sign(message))]), publicKey };
}
