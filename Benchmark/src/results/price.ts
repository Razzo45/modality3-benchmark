/**
 * The cost of one call to the tested model, worked out from its token counts and the prices
 * entered with the run, for an API that reports no cost of its own (Gemini, Anthropic and
 * OpenAI report tokens only; OpenRouter reports the cost itself).
 *
 * Prices are in US dollars per million tokens, as providers list them. Output tokens include
 * thinking tokens, which providers charge at the output price. Cached input tokens are charged
 * at the cached price when one was entered, and at the input price otherwise. A provider that
 * charges more above some request size is not modelled: one price per kind is all this knows.
 */
export interface Prices {
  /** Dollars per million input tokens. */
  priceInput: number | null;
  /** Dollars per million output tokens, thinking included. */
  priceOutput: number | null;
  /** Dollars per million cached input tokens. */
  priceCached: number | null;
}

export function hasPrices(prices: Partial<Prices> | undefined): prices is Prices & { priceInput: number; priceOutput: number } {
  return typeof prices?.priceInput === "number" && typeof prices.priceOutput === "number";
}

/** Null when no input and output price were entered. */
export function costOf(tokens: { inputTokens: number; outputTokens: number; cachedTokens: number }, prices: Partial<Prices> | undefined): number | null {
  if (!hasPrices(prices)) return null;
  const cached = Math.min(tokens.cachedTokens, tokens.inputTokens);
  const dollars = ((tokens.inputTokens - cached) * prices.priceInput + cached * (prices.priceCached ?? prices.priceInput) + tokens.outputTokens * prices.priceOutput) / 1_000_000;
  return Math.round(dollars * 1e6) / 1e6;
}
