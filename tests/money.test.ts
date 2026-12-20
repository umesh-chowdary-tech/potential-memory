import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors.js";
import { formatUsd, parseUsdToCents } from "../src/money.js";

describe("exact money handling (R9)", () => {
  it("parses dollar strings to exact cents", () => {
    expect(parseUsdToCents("300")).toBe(30000);
    expect(parseUsdToCents("300.5")).toBe(30050);
    expect(parseUsdToCents("300.05")).toBe(30005);
    expect(parseUsdToCents("0.01")).toBe(1);
    expect(parseUsdToCents("1000000.00")).toBe(100_000_000);
    expect(parseUsdToCents("0.29")).toBe(29); // 0.29 * 100 is 28.999999999999996 in floating point
  });

  it("rejects anything that is not a plain positive dollar amount", () => {
    for (const bad of ["", "0", "0.00", "-1", "+1", "1.234", "1,000", "$5", "1e3", " 5", "5 ", "1000000.01", "abc", "."]) {
      expect(() => parseUsdToCents(bad), bad).toThrow(AppError);
    }
  });

  it("formats cents back to dollars", () => {
    expect(formatUsd(30000)).toBe("300.00");
    expect(formatUsd(5)).toBe("0.05");
    expect(formatUsd(970000)).toBe("9700.00");
  });
});
