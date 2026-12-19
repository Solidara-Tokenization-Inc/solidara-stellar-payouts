// The demo server's API (web/server/index.ts). Amounts arrive as strings of
// 7-decimal integer units, so nothing loses precision on the way.

export type Config = {
  network: string;
  rpcUrl: string;
  passphrase: string;
  explorer: string;
  payouts: string;
  admin: string;
  token: { address: string; name: string; symbol: string; decimals: number };
  payoutAsset: { address: string; code: string; issuer: string; decimals: number };
  transactions: Record<string, string>;
  passkeys: { accountWasmHash: string; webauthnVerifier: string; nativeToken: string; relayerUrl: string };
};

export type Round = { n: number; amount: string; eligible_supply: string; from: string; memo: string; timestamp: string };

export type Offering = {
  name: string;
  symbol: string;
  totalSupply: string;
  book: {
    pool: string;
    total_deposited: string;
    total_paid: string;
    excluded_supply: string;
    rounds: number;
  } | null;
  rounds: Round[];
};

export type Position = {
  account: string;
  units: string;
  claimable: string;
  canClaim: boolean;
  frozen: boolean;
  verified: boolean;
  cash: string;
  excluded: boolean;
};

export type Holder = Position & { label: string };

export const demoCode = {
  get: () => sessionStorage.getItem("solidara-demo-code") ?? "",
  set: (c: string) => sessionStorage.setItem("solidara-demo-code", c),
};

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body) headers["content-type"] = "application/json";
  if (path.startsWith("/api/issuer/") && demoCode.get()) headers["x-demo-code"] = demoCode.get();
  const res = await fetch(path, { ...init, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `request failed (${res.status})`);
  return body as T;
}

const post = <T>(path: string, body: unknown) => call<T>(path, { method: "POST", body: JSON.stringify(body) });

export const api = {
  config: () => call<Config>("/api/config"),
  state: (account?: string | null) =>
    call<{ offering: Offering; position: Position | null }>(
      "/api/state" + (account ? `?account=${encodeURIComponent(account)}` : ""),
    ),
  holders: () => call<{ holders: Holder[] }>("/api/holders"),
  onboard: (account: string) => post<{ account: string; steps: { step: string; hash: string }[] }>("/api/onboard", { account }),
  deposit: (amount: number, memo: string) => post<{ round: number; hash: string }>("/api/issuer/deposit", { amount, memo }),
  freeze: (account: string, frozen: boolean) => post<{ hash: string }>("/api/issuer/freeze", { account, frozen }),
  push: (accounts: string[]) => post<{ paid: string; hash: string }>("/api/issuer/push", { accounts }),
};
