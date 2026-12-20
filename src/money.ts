import { AppError } from "./errors.js";

// All money is stored and computed as integer cents (R9). No floating point anywhere.
export const MAX_AMOUNT_CENTS = 100_000_000; // $1,000,000.00 per request

/** Exact format accepted at the MCP boundary: whole dollars with up to 2 decimals, e.g. "300", "300.5", "300.05". */
export const USD_PATTERN = /^\d{1,7}(\.\d{1,2})?$/;

/**
 * Parse a US dollar string into exact integer cents (R9), using string arithmetic only.
 * Tools take dollars as strings (approved design) so a model can't send 300 meaning $300 and get $3.00.
 */
export function parseUsdToCents(input: string): number {
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(input);
  if (!m) {
    throw new AppError(
      "VALIDATION_ERROR",
      'amount must be US dollars like "300" or "300.00": digits, at most 2 decimals, no sign, commas or symbols.',
      { amount: input },
    );
  }
  const cents = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  if (cents <= 0 || cents > MAX_AMOUNT_CENTS) {
    throw new AppError("VALIDATION_ERROR", `amount must be between 0.01 and ${formatUsd(MAX_AMOUNT_CENTS)}.`, { amount: input });
  }
  return cents;
}

export function formatUsd(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.trunc(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  return `${sign}${dollars}.${rem}`;
}
