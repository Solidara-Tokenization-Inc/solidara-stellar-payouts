// B1 — the investor statement. One screen walks through every state:
// no passkey yet → getting set up → rent waiting → claimed, plus on hold.

import { useCallback, useEffect, useState } from "react";
import { api, type Config, type Offering, type Position } from "../lib/api";
import { day, money, perUnit, roman, units } from "../lib/format";
import { claim, createPasskeyWallet, dismissed, restore, signInWithPasskey, signOut } from "../lib/wallet";

type Phase = "loading" | "signed-out" | "creating" | "setting-up" | "ready";

export function Statement({ cfg }: { cfg: Config }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [wallet, setWallet] = useState<string | null>(null);
  const [offering, setOffering] = useState<Offering | null>(null);
  const [pos, setPos] = useState<Position | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notApproved, setNotApproved] = useState(false);
  const [receipt, setReceipt] = useState<{ amount: string; hash: string } | null>(null);
  const [setup, setSetup] = useState<string[]>([]);

  const refresh = useCallback(async (w: string | null) => {
    const s = await api.state(w);
    setOffering(s.offering);
    setPos(s.position);
    return s.position;
  }, []);

  // Joining: verify the new wallet (demo KYC stand-in) and give it units.
  const join = useCallback(async (w: string) => {
    setPhase("setting-up");
    setSetup(["wallet"]);
    const p = await refresh(w);
    if (!p || !p.verified || p.units === "0") {
      await api.onboard(w);
      setSetup(["wallet", "identity", "units"]);
    }
    await refresh(w);
    setPhase("ready");
  }, [refresh]);

  useEffect(() => {
    (async () => {
      const w = await restore(cfg);
      setWallet(w);
      if (!w) {
        await refresh(null);
        setPhase("signed-out");
        return;
      }
      await join(w).catch((e) => { setError(String(e?.message ?? e)); setPhase("ready"); });
    })();
  }, [cfg, join, refresh]);

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotApproved(false);
    try {
      await fn();
    } catch (e) {
      if (dismissed(e)) setNotApproved(true);
      else setError(e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const onCreate = () => guard(async () => {
    setPhase("creating");
    try {
      const w = await createPasskeyWallet(cfg);
      setWallet(w);
      await join(w);
    } catch (e) {
      setPhase("signed-out");
      throw e;
    }
  });

  const onSignIn = () => guard(async () => {
    const w = await signInWithPasskey(cfg);
    if (!w) return;
    setWallet(w);
    await join(w);
  });

  const onClaim = () => guard(async () => {
    if (!wallet || !pos) return;
    const amount = pos.claimable;
    const hash = await claim(cfg, wallet);
    setReceipt({ amount, hash });
    await refresh(wallet);
  });

  const onSignOut = () => guard(async () => {
    await signOut(cfg);
    setWallet(null);
    setPos(null);
    setReceipt(null);
    setPhase("signed-out");
  });

  const rounds = [...(offering?.rounds ?? [])].reverse();
  const latest = rounds[0];
  const due = pos ? BigInt(pos.claimable) : 0n;
  const earning = offering?.book ? BigInt(offering.totalSupply) - BigInt(offering.book.excluded_supply) : 0n;
  const tx = (h: string) => `${cfg.explorer}/tx/${h}`;

  let headline = "Rent, paid to everyone who holds Harbor Street Duplex.";
  if (phase === "ready" && pos) {
    if (receipt) headline = "Paid. It is in your wallet.";
    else if (pos.frozen) headline = "Your share is safe. It waits for you.";
    else if (due > 0n) headline = `The ${latest?.memo ?? "rent"} is in. Your share is waiting.`;
    else headline = "You are on the ledger. The next rent comes to you.";
  }

  return (
    <main className="statement">
      <figure className="photo" role="img" aria-label="An architect with her model of a two-family house">
        <figcaption>An architect with her model of a two-family house. Solidara example offering, Stellar testnet.</figcaption>
      </figure>

      <div className="col">
        <header className="topbar">
          <a className="wordmark" href="/">Solidara</a>
          {wallet ? (
            <><span className="eyebrow who">Signed in with a passkey</span><button className="link eyebrow" onClick={onSignOut} disabled={busy}>Sign out</button></>
          ) : (
            <span className="eyebrow who">Investor statement</span>
          )}
          <span className="tag">STELLAR TESTNET</span>
        </header>

        <div style={{ height: 88 }} />
        <div className="eyebrow">Statement · {offering?.name ?? "Harbor Street Duplex"} · {offering?.symbol ?? "HSD"}</div>
        <h1>{headline}</h1>

        {phase === "loading" && <p className="small">Reading the ledger on Stellar…</p>}

        {(phase === "signed-out" || phase === "creating") && (
          <div className="panel" aria-live="polite">
            <div className="status"><span className="dot" /><span className="eyebrow">New here</span></div>
            <h2>Make your passkey</h2>
            <p className="small" style={{ margin: 0 }}>
              Your wallet is a passkey on this device: Face ID, Touch ID or your fingerprint. No app to install, no seed phrase to write down.
            </p>
            <button className="btn primary block" onClick={onCreate} disabled={busy}>
              {phase === "creating" ? "Creating your wallet on Stellar…" : "Create a passkey"}
            </button>
            <button className="btn block" onClick={onSignIn} disabled={busy}>I already have one</button>
          </div>
        )}

        {phase === "setting-up" && (
          <div className="panel" aria-live="polite">
            <div className="status"><span className="dot green" /><span className="eyebrow">Setting up</span></div>
            <h2>Getting you ready</h2>
            <div className="steps">
              <div><span className={"m" + (setup.includes("wallet") ? " ok" : "")}>{setup.includes("wallet") ? "✓" : "•"}</span>Passkey wallet created on Stellar</div>
              <div><span className={"m" + (setup.includes("identity") ? " ok" : "")}>{setup.includes("identity") ? "✓" : "•"}</span>Identity checked (demo: KYC and AML stand-in)</div>
              <div><span className={"m" + (setup.includes("units") ? " ok" : "")}>{setup.includes("units") ? "✓" : "•"}</span>Adding 100 {offering?.symbol ?? "HSD"} to your wallet</div>
            </div>
            <p className="small" style={{ margin: 0 }}>About 30 seconds. Keep this page open.</p>
          </div>
        )}

        {phase === "ready" && pos && (
          <>
            {receipt ? null : pos.frozen ? (
              <div className="panel">
                <div className="status"><span className="dot red" /><span className="eyebrow">On hold</span></div>
                <h2>Your wallet is on hold</h2>
                <p className="small" style={{ margin: 0 }}>
                  The issuer froze this wallet, so payouts wait. Nothing is lost: your share keeps adding up and you can claim it once the hold is lifted.
                  {due > 0n && ` ${money(due)} TUSDC is waiting for you.`}
                </p>
              </div>
            ) : (
              <>
                <div className="figure">
                  <span className={"n" + (due > 0n ? "" : " ink")}>{money(due)}</span>
                  <span className="mono muted">TUSDC</span>
                </div>
                <p className="body" style={{ margin: "4px 0 28px" }}>
                  For your {units(pos.units)} units
                  {earning > 0n && BigInt(pos.units) > 0n && !pos.excluded
                    ? `, ${(Number((BigInt(pos.units) * 10000n) / earning) / 100).toFixed(1)}% of the ${units(earning)} units that earn rent.`
                    : "."}
                  {BigInt(pos.cash) > 0n && ` You have been paid ${money(pos.cash)} TUSDC so far.`}
                </p>
                <button className="btn primary block" onClick={onClaim} disabled={busy || due === 0n || !pos.canClaim}>
                  {busy ? "Waiting for your passkey…" : due > 0n ? `Claim ${money(due)} TUSDC with Face ID` : "Nothing to claim yet"}
                </button>
                <p className="small" style={{ marginTop: 14 }}>
                  You approve it on this device. No wallet app, no network fee. Before it pays, the contract checks that you are still a verified investor and your wallet is not frozen.
                  {due === 0n && <> Rent arrives when the issuer pays it: <a href="/issuer">open the issuer console</a> to pay a round in this demo.</>}
                </p>
              </>
            )}
            {receipt && (
              <div className="panel">
                <div className="status"><span className="dot green" /><span className="eyebrow">Paid</span></div>
                <h2>{money(receipt.amount)} TUSDC is in your wallet</h2>
                <div className="receipt">Transaction {receipt.hash}</div>
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                  <a className="btn" href={tx(receipt.hash)} target="_blank" rel="noreferrer">See it on Stellar Expert</a>
                  <button className="btn" onClick={() => setReceipt(null)}>Back to my statement</button>
                </div>
              </div>
            )}
          </>
        )}

        {notApproved && (
          <div className="panel" style={{ marginTop: 20 }}>
            <div className="status"><span className="dot" /><span className="eyebrow">Not approved</span></div>
            <h2>You closed the passkey prompt</h2>
            <p className="small" style={{ margin: 0 }}>Nothing was signed and nothing moved. Try again when you are ready.</p>
          </div>
        )}
        {error && <p className="error" role="alert">{error}</p>}

        <section className="ledger" aria-label="Payout rounds">
          <div className="eyebrow" style={{ paddingBottom: 6 }}>The ledger</div>
          {rounds.length === 0 && <p className="small">No rent has been paid yet.</p>}
          {rounds.map((r) => (
            <div className="row" key={r.n}>
              <span className="num">{roman(r.n)}</span>
              <div>
                <div className="title">{r.memo}</div>
                <div className="eyebrow">
                  {money(r.amount)} TUSDC shared by {units(r.eligible_supply)} units · {day(r.timestamp)}
                </div>
              </div>
              <span className="amt">{perUnit(r.amount, r.eligible_supply)}</span>
              <span className="eyebrow st">per unit</span>
            </div>
          ))}
        </section>

        <div className="foot">
          {wallet && (
            <div>
              <span className="eyebrow">Your wallet</span>
              <a className="mono" href={`${cfg.explorer}/contract/${wallet}`} target="_blank" rel="noreferrer">{wallet}</a>
            </div>
          )}
          <div>
            <span className="eyebrow">Payouts contract</span>
            <a className="mono" href={`${cfg.explorer}/contract/${cfg.payouts}`} target="_blank" rel="noreferrer">{cfg.payouts}</a>
          </div>
        </div>
      </div>
    </main>
  );
}
