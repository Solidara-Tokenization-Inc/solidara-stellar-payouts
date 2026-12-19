// The relayer must only sponsor a wallet-signed `claim` on the payouts
// contract, or a smart account deployment. In particular it must refuse an
// admin function sent with no authorization entries (the fee payer's own
// signature would otherwise satisfy a source-account auth).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { expiresTooSoon, refuseReason, type RelayPolicy } from "./relay.ts";

const PAYOUTS = StrKey.encodeContract(Buffer.alloc(32, 1));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 2));
const WALLET = StrKey.encodeContract(Buffer.alloc(32, 3));
const ACCOUNT_WASM = "ab".repeat(32);
const policy: RelayPolicy = { calls: { [PAYOUTS]: ["claim"] }, accountWasmHashes: [ACCOUNT_WASM], maxFeeStroops: 20_000_000 };

const call = (contract: string, fn: string, args: xdr.ScVal[] = []) =>
  xdr.HostFunction.fromXdrObject({
    type: 0,
    invokeContract: {
      contractAddress: Address.fromString(contract).toScAddress().toXdrObject(),
      functionName: new TextEncoder().encode(fn),
      args: args.map((a) => a.toXdrObject()),
    },
  } as never);

const invocation = (contract: string, fn: string) => ({
  function: { type: 0, contractFn: {
    contractAddress: Address.fromString(contract).toScAddress().toXdrObject(),
    functionName: new TextEncoder().encode(fn),
    args: [],
  } },
  subInvocations: [],
});

const addressAuth = (who: string, contract: string, fn: string) =>
  xdr.SorobanAuthorizationEntry.fromXdrObject({
    credentials: { type: 1, address: {
      address: Address.fromString(who).toScAddress().toXdrObject(),
      nonce: 1n, signatureExpirationLedger: 100, signature: xdr.ScVal.scvVoid().toXdrObject(),
    } },
    rootInvocation: invocation(contract, fn),
  } as never);

const sourceAuth = (contract: string, fn: string) =>
  xdr.SorobanAuthorizationEntry.fromXdrObject({ credentials: { type: 0 }, rootInvocation: invocation(contract, fn) } as never);

const claim = () => call(PAYOUTS, "claim", [Address.fromString(TOKEN).toScVal(), Address.fromString(WALLET).toScVal()]);

test("sponsors a wallet-signed claim", () => {
  assert.equal(refuseReason(claim(), [addressAuth(WALLET, PAYOUTS, "claim")], policy), null);
});

test("refuses a claim with no authorization (would be signed by the fee payer)", () => {
  assert.match(refuseReason(claim(), [], policy) ?? "", /signed authorization/);
});

test("refuses source-account authorizations", () => {
  assert.match(refuseReason(claim(), [sourceAuth(PAYOUTS, "claim")], policy) ?? "", /address/);
});

test("refuses admin functions on demo contracts, even with auth", () => {
  const mint = call(TOKEN, "mint", [Address.fromString(WALLET).toScVal(), nativeToScVal(10n ** 18n, { type: "i128" })]);
  assert.match(refuseReason(mint, [], policy) ?? "", /not sponsored/);
  const deposit = call(PAYOUTS, "deposit");
  assert.match(refuseReason(deposit, [addressAuth(WALLET, PAYOUTS, "deposit")], policy) ?? "", /not sponsored/);
  const grant = call(PAYOUTS, "grant_role");
  assert.match(refuseReason(grant, [], policy) ?? "", /not sponsored/);
});

test("refuses other contracts and wasm uploads", () => {
  const other = StrKey.encodeContract(Buffer.alloc(32, 9));
  assert.match(refuseReason(call(other, "claim"), [addressAuth(WALLET, other, "claim")], policy) ?? "", /not sponsored/);
  const upload = xdr.HostFunction.fromXdrObject({ type: 2, wasm: new Uint8Array([0, 97, 115, 109]) } as never);
  assert.match(refuseReason(upload, [], policy) ?? "", /uploading/);
});

test("sponsors only smart-account deployments", () => {
  const deploy = (hashHex: string) => xdr.HostFunction.fromXdrObject({
    type: 3,
    createContractV2: {
      contractIdPreimage: { type: 0, fromAddress: { address: Address.fromString(Keypair.random().publicKey()).toScAddress().toXdrObject(), salt: new Uint8Array(32) } },
      executable: { type: 0, wasmHash: Buffer.from(hashHex, "hex") },
      constructorArgs: [],
    },
  } as never);
  assert.equal(refuseReason(deploy(ACCOUNT_WASM), [], policy), null);
  assert.match(refuseReason(deploy("cd".repeat(32)), [], policy) ?? "", /not a smart account/);
  assert.match(refuseReason(deploy(ACCOUNT_WASM), [sourceAuth(PAYOUTS, "x")], policy) ?? "", /address/);
});

test("refuses signatures that expire within 10 ledgers", () => {
  const entry = addressAuth(WALLET, PAYOUTS, "claim"); // expires at ledger 100
  assert.equal(expiresTooSoon([entry], 50), null);
  assert.match(expiresTooSoon([entry], 95) ?? "", /expires too soon/);
  assert.match(expiresTooSoon([entry], 100) ?? "", /expires too soon/);
});
