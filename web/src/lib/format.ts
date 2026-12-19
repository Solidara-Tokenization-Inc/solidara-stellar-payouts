// Formatting for 7-decimal token amounts held as integer strings.

const SCALE = 10_000_000n;

/** "4000000000" → "400.00" (rounded down, thousands separated). */
export function money(units: string | bigint, dp = 2): string {
  const v = BigInt(units);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / SCALE;
  const frac = ((abs % SCALE) * 10n ** BigInt(dp)) / SCALE;
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + (dp ? `${w}.${frac.toString().padStart(dp, "0")}` : w);
}

/** Whole token units, e.g. "1000000000" → "100". */
export const units = (u: string | bigint) => money(u, 0);

/** Payout per token unit for a round, in the payout asset. */
export function perUnit(amount: string, eligible: string): string {
  const e = BigInt(eligible);
  if (e === 0n) return "0.00";
  return money((BigInt(amount) * SCALE) / e, 4);
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
export function day(unixSeconds: string | number): string {
  const d = new Date(Number(unixSeconds) * 1000);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${d.getUTCFullYear()}`;
}

export function roman(n: number): string {
  const map: [number, string][] = [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]];
  let out = "";
  for (const [v, s] of map) while (n >= v) { out += s; n -= v; }
  return out;
}
