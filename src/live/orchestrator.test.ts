import { describe, expect, it } from "vitest";
import { assertPricesThreshold, PRICES_MIN } from "./orchestrator.js";

describe("assertPricesThreshold", () => {
  it("allows values at or above the minimum", () => {
    expect(() => assertPricesThreshold(PRICES_MIN)).not.toThrow();
    expect(() => assertPricesThreshold(0.99897)).not.toThrow();
  });

  it("blocks values below the minimum", () => {
    expect(() => assertPricesThreshold(0.874)).toThrow(/startup blocked/i);
    expect(() => assertPricesThreshold(undefined)).toThrow(/startup blocked/i);
  });
});
