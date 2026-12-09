/**
 * Figures of the Model usage window as text, and the budget form's inputs read back, without React
 * (docs/model.md#budgets).
 */

/** 1234 → 1.2K, 1234567 → 1.23M, 2689400000 → 2.69B; a missing figure is a dash. */
export const fmtTokens = (n: number | undefined): string => {
  if (n === undefined) return "–";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return String(n);
};

export const fmtCost = (usd: number | undefined): string => {
  if (usd === undefined) return "–";
  if (usd >= 100) return `$${usd.toFixed(0)}`;
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(3)}`;
};

/** The budget form's tokens: `2M`, `500k`, `1.5m`, `2,000,000`; undefined when it is not a whole count above 0. */
export function parseTokens(raw: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*([kmb])?$/i.exec(raw.trim().replaceAll(",", "").replaceAll("_", ""));
  if (!m) return undefined;
  const unit = { "": 1, k: 1e3, m: 1e6, b: 1e9 }[(m[2] ?? "").toLowerCase() as "" | "k" | "m" | "b"];
  const n = Math.round(Number(m[1]) * unit);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

/** The zone a new budget's day is counted in: this browser's (docs/time.md: the person's detected zone), else UTC. */
export function budgetZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
