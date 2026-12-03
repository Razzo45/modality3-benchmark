// The cost of a call, worked out from token counts when the API reports none.
import { describe, expect, it } from "vitest";
import { costOf } from "@/results/price";
import { parseModelSpec } from "@/providers";

describe("the cost of a call from entered prices", () => {
  it("charges input and output at their prices, thinking as output", () => {
    // 87,620 in and 3,843 out at $2 and $12 per million.
    expect(costOf({ inputTokens: 87_620, outputTokens: 3_843, cachedTokens: 0 }, { priceInput: 2, priceOutput: 12, priceCached: null })).toBe(0.221356);
  });
  it("charges cached input at its own price when one was entered, and as input otherwise", () => {
    const tokens = { inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 400_000 };
    expect(costOf(tokens, { priceInput: 2, priceOutput: 12, priceCached: 0.5 })).toBe(1.4);
    expect(costOf(tokens, { priceInput: 2, priceOutput: 12, priceCached: null })).toBe(2);
  });
  it("works out nothing when no prices were entered", () => {
    expect(costOf({ inputTokens: 10, outputTokens: 10, cachedTokens: 0 }, { priceInput: null, priceOutput: null, priceCached: null })).toBeNull();
    expect(costOf({ inputTokens: 10, outputTokens: 10, cachedTokens: 0 }, undefined)).toBeNull();
  });
  it("reads the prices from the run form, an empty box as none", () => {
    const spec = parseModelSpec({ api: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", modelId: "m", settings: { maxOutputTokens: 100, priceInput: "2", priceOutput: "12", priceCached: "" } });
    expect(spec.settings).toMatchObject({ priceInput: 2, priceOutput: 12, priceCached: null });
    expect(() => parseModelSpec({ api: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", modelId: "m", settings: { maxOutputTokens: 100, priceInput: "cheap" } })).toThrow(/price/);
  });
});
