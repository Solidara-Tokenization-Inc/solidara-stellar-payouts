// The JS claim signer must produce byte-identical output to the vendored Rust
// signer (vendor/oz-rwa-sign-claim) for the same key, addresses and time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { signClaim } from "./claims.ts";

const BIN = resolve(import.meta.dirname, "../../vendor/oz-rwa-sign-claim/target/release/rwa-sign-claim");
const SEED = "11".repeat(32);
const ISSUER = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const IDENTITY = "GA5WUJ54Z23KILLCUOUNAKTPBVZWKMQVO4O6EQ5GHLAERIMLLHNCSKYH";

test("matches the Rust claim signer", { skip: !existsSync(BIN) && "build vendor/oz-rwa-sign-claim first" }, () => {
  for (const topic of [1, 2]) {
    const out = execFileSync(BIN, ["--secret-key", SEED, "--claim-issuer", ISSUER, "--identity", IDENTITY,
      "--claim-topic", String(topic), "--network", "testnet"]).toString();
    const field = (k: string) => out.match(new RegExp(`^--${k}\\s+([0-9a-f]+)`, "m"))![1];
    const now = Number(BigInt("0x" + field("data").slice(0, 16)));
    const js = signClaim({ seedHex: SEED, passphrase: "Test SDF Network ; September 2015",
      claimIssuer: ISSUER, identity: IDENTITY, topic, now });
    assert.equal(js.data.toString("hex"), field("data"));
    assert.equal(js.signature.toString("hex"), field("signature"));
    assert.equal(js.publicKey.toString("hex"), field("public-key"));
  }
});
