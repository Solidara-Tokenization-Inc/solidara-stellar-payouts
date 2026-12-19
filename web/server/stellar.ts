// Thin Soroban helpers for the demo server: read calls by simulation, and
// admin-signed writes through one serialized queue (one source account, so
// sequence numbers must not race).

import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

export type Net = { rpcUrl: string; passphrase: string };

export class Chain {
  readonly server: rpc.Server;
  private queue: Promise<unknown> = Promise.resolve();
  /** Submissions waiting in the queue, so the server can refuse when it is backed up. */
  pending = 0;

  constructor(readonly net: Net, readonly admin: Keypair) {
    this.server = new rpc.Server(net.rpcUrl, { allowHttp: net.rpcUrl.startsWith("http://") });
  }

  /** Simulate a read-only call and return its value as native JS. */
  async read<T = unknown>(contractId: string, method: string, ...args: xdr.ScVal[]): Promise<T> {
    const source = await this.server.getAccount(this.admin.publicKey());
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.net.passphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error}`);
    const ret = sim.result?.retval;
    return (ret ? scValToNative(ret) : undefined) as T;
  }

  /** Like read(), but resolves to `fallback` when the call fails. */
  async tryRead<T>(contractId: string, method: string, fallback: T, ...args: xdr.ScVal[]): Promise<T> {
    try {
      return await this.read<T>(contractId, method, ...args);
    } catch {
      return fallback;
    }
  }

  /** Admin-signed contract call. Resolves to the return value and the tx hash. */
  invoke(contractId: string, method: string, ...args: xdr.ScVal[]) {
    return this.submitOp(new Contract(contractId).call(method, ...args));
  }

  /** Deploys a contract from an uploaded wasm hash, admin as deployer. */
  deploy(wasmHashHex: string, constructorArgs: xdr.ScVal[]) {
    return this.submitOp(
      Operation.createCustomContract({
        address: Address.fromString(this.admin.publicKey()),
        wasmHash: Buffer.from(wasmHashHex, "hex"),
        salt: Keypair.random().rawPublicKey(),
        constructorArgs,
      }),
    );
  }

  /** Builds, simulates, signs (admin as source) and submits one operation. */
  submitOp(op: xdr.Operation) {
    return this.serial(async () => {
      const source = await this.server.getAccount(this.admin.publicKey());
      const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.net.passphrase })
        .addOperation(op)
        .setTimeout(60)
        .build();
      const prepared = await this.server.prepareTransaction(tx);
      prepared.sign(this.admin);
      return this.send(prepared);
    });
  }

  /** Sends a signed transaction and waits for it to land. */
  async send(tx: Parameters<rpc.Server["sendTransaction"]>[0]) {
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      throw new Error(`send failed: ${sent.status} ${sent.errorResult ? sent.errorResult.toXDR("base64") : ""}`);
    }
    const done = await this.server.pollTransaction(sent.hash, { attempts: 30 });
    if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`transaction ${sent.hash} ${done.status}`);
    }
    const ret = done.returnValue ? scValToNative(done.returnValue) : undefined;
    return { hash: sent.hash, value: ret as unknown };
  }

  /** Runs `fn` after every earlier admin submission has settled. */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    this.pending++;
    const run = this.queue.then(fn, fn).finally(() => { this.pending--; });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

// ---- ScVal builders ----
export const addr = (a: string) => Address.fromString(a).toScVal();
export const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
export const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
export const str = (s: string) => nativeToScVal(s, { type: "string" });
export const bytes = (b: Buffer) => xdr.ScVal.scvBytes(b);
export const bool = (b: boolean) => xdr.ScVal.scvBool(b);
export const vecOf = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);
export const sym = (s: string) => xdr.ScVal.scvSymbol(s);

/** OpenZeppelin `CountryProfile { country: Individual(Residence(code)), metadata: None }`. */
export function residenceProfile(countryCode: number): xdr.ScVal {
  const country = vecOf([sym("Individual"), vecOf([sym("Residence"), u32(countryCode)])]);
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sym("country"), val: country }),
    new xdr.ScMapEntry({ key: sym("metadata"), val: xdr.ScVal.scvVoid() }),
  ]);
}
