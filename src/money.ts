// All money is stored and computed as integer cents (R9). No floating point.
export const MAX_AMOUNT_CENTS = 100_000_000; // $1,000,000.00 per request

export function formatUsd(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.trunc(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  return `${sign}${dollars}.${rem}`;
}
