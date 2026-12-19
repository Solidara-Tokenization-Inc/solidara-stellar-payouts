// B2 — the issuer console: pay a rent round, hold or release a wallet, and
// pay holders directly. Demo only: the server signs as the issuer (testnet).

import { useCallback, useEffect, useState } from "react";
import { api, demoCode, type Config, type Holder, type Offering } from "../lib/api";
import { money, units } from "../lib/format";

export function Issuer({ cfg }: { cfg: Config }) {
  const [offering, setOffering] = useState<Offering | null>(null);
  const [holders, setHolders] = useState<Holder[]>([]);
  const [amount, setAmount] = useState("200");
  const [memo, setMemo] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [last, setLast] = useState<{ what: string; hash: string } | null>(null);

  const load = useCallback(async () => {
    const [s, h] = await Promise.all([api.state(), api.holders()]);
    setOffering(s.offering);
    setHolders(h.holders);
  }, []);
  useEffect(() => {
    // The server prints /issuer#code=…; keep the code for this tab and drop it from the address bar.
    const m = location.hash.match(/code=([A-Za-z0-9_-]+)/);
    if (m) { demoCode.set(m[1]); history.replaceState(null, "", location.pathname); }
    load().catch((e) => setError(e.message));
  }, [load]);

  const run = async (key: string, what: string, fn: () => Promise<{ hash: string }>) => {
    setBusy(key);
    setError(null);
    try {
      const r = await fn();
      setLast({ what, hash: r.hash });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const book = offering?.book;
  const next = (book?.rounds ?? 0) + 1;
  const memoText = memo.trim() || `Rent, round ${next}`;
  const earning = offering && book ? BigInt(offering.totalSupply) - BigInt(book.excluded_supply) : 0n;
  const whole = Number(amount);
  const valid = Number.isInteger(whole) && whole >= 1 && whole <= 5000;
  const per = valid && earning > 0n ? money((BigInt(whole) * 10_000_000n * 10_000_000n) / earning, 4) : "—";
  const waiting = book ? BigInt(book.pool) : 0n;

  return (
    <main>
      <header className="band">
        <div className="topbar">
          <a className="wordmark" href="/">Solidara</a>
          <span className="eyebrow ink">Issuer console · demo</span>
          <span className="tag">STELLAR TESTNET</span>
        </div>
        <div className="grow" />
        <div className="eyebrow ink">{offering?.name ?? "Harbor Street Duplex"} · Payouts</div>
        <h1>Pay the rent. Every holder gets their share.</h1>
      </header>

      <div className="grid3">
        <section aria-label="New payout">
          <div className="eyebrow green">I · New payout, round {next}</div>
          <div className="field">
            <label htmlFor="amt">Amount</label>
            <div className="box">
              <input id="amt" className="big" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ""))} />
              <span className="eyebrow">TUSDC</span>
            </div>
          </div>
          <div className="field">
            <label htmlFor="memo">What it is for</label>
            <div className="box"><input id="memo" className="text" placeholder={memoText} value={memo} maxLength={64} onChange={(e) => setMemo(e.target.value)} /></div>
          </div>
          <p className="small" style={{ margin: 0 }}>
            {per} TUSDC for each of the {units(earning)} units that earn rent.
            {book && BigInt(book.excluded_supply) > 0n && ` The treasury's ${units(book.excluded_supply)} unsold units are left out.`}
          </p>
          <button className="btn primary block" disabled={!valid || busy !== null}
            onClick={() => run("deposit", `Paid ${whole} TUSDC: ${memoText}`, () => api.deposit(whole, memoText))}>
            {busy === "deposit" ? "Paying on Stellar…" : valid ? `Pay ${whole.toLocaleString("en-US")} TUSDC to holders` : "Enter 1 to 5,000 TUSDC"}
          </button>
          {last && <p className="receipt">{last.what}. <a href={`${cfg.explorer}/tx/${last.hash}`} target="_blank" rel="noreferrer">Transaction {last.hash}</a></p>}
          {error && <p className="error" role="alert">{error}</p>}
          {error?.includes("demo code") && (
            <div className="field">
              <label htmlFor="code">Demo code</label>
              <div className="box"><input id="code" className="text" type="password" defaultValue={demoCode.get()} onChange={(e) => demoCode.set(e.target.value)} /></div>
            </div>
          )}
        </section>

        <section aria-label="Holders" style={{ gap: 0 }}>
          <div className="eyebrow green" style={{ paddingBottom: 6 }}>II · Holders</div>
          {holders.map((h) => {
            const status = h.excluded ? `${h.label} · left out` : h.frozen ? "Frozen · waits for you to clear it" : h.verified ? `Verified · ${h.label}` : `Not verified · ${h.label}`;
            const color = h.excluded ? "" : h.frozen ? "red" : h.verified ? "green" : "";
            return (
              <div className="holder" key={h.account}>
                <a className="mono" href={`${cfg.explorer}/${h.account.startsWith("C") ? "contract" : "account"}/${h.account}`} target="_blank" rel="noreferrer">{h.account}</a>
                <div className="line">
                  <span className={`eyebrow ${color}`}>{status}</span>
                  <span className="figs">{units(h.units)} {offering?.symbol ?? "HSD"}</span>
                  <span className="figs green">{h.excluded ? "—" : money(h.claimable)}</span>
                  {!h.excluded && (
                    <button className="link" disabled={busy !== null}
                      onClick={() => run(h.account, `${h.frozen ? "Released" : "Froze"} ${h.account}`, () => api.freeze(h.account, !h.frozen))}>
                      {busy === h.account ? "…" : h.frozen ? "Unfreeze" : "Freeze"}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          <div style={{ display: "flex", gap: 14, alignItems: "center", paddingTop: 20 }}>
            <button className="btn" disabled={busy !== null || holders.length === 0}
              onClick={() => run("push", "Paid every eligible holder", () => api.push(holders.filter((h) => !h.excluded).map((h) => h.account)))}>
              {busy === "push" ? "Paying…" : "Pay everyone now"}
            </button>
            <span className="small">Frozen and unverified holders are skipped. Their share waits.</span>
          </div>
        </section>

        <section aria-label="The book" style={{ gap: 0 }}>
          <div className="eyebrow green" style={{ paddingBottom: 6 }}>III · The book</div>
          <div className="book-big">
            <span className="eyebrow">Waiting to be claimed</span>
            <span className="n">{money(waiting)}</span>
          </div>
          <div className="fact"><span className="eyebrow">Paid out so far</span><span>{book ? `${money(book.total_paid)} TUSDC, ${book.rounds} rounds` : "—"}</span></div>
          <div className="fact"><span className="eyebrow">Units that earn</span><span>{offering ? `${units(earning)} of ${units(offering.totalSupply)} ${offering.symbol}` : "—"}</span></div>
          <div className="fact"><span className="eyebrow">Payouts contract</span><a className="mono" href={`${cfg.explorer}/contract/${cfg.payouts}`} target="_blank" rel="noreferrer">{cfg.payouts}</a></div>
          <div className="fact"><span className="eyebrow">Checked on every claim</span><span>Identity verified, wallet not frozen</span></div>
          <p className="small" style={{ marginTop: 16 }}><a href="/">Back to the investor statement</a></p>
        </section>
      </div>
    </main>
  );
}
