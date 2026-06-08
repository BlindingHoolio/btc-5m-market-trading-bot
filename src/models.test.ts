import { describe, expect, it } from "vitest";
import { decisionBucketTs } from "./models.js";
import { polymarketFillFee } from "./models.js";

describe("decisionBucketTs", () => {
  it("aligns wall seconds", () => {
    expect(decisionBucketTs(1780179003.9, 1)).toBe(1780179003);
    expect(decisionBucketTs(1780179007, 5)).toBe(1780179005);
  });
});

describe("polymarket fill fee", () => {
  it("crypto taker fee peaks at money", () => {
    const f50 = polymarketFillFee(100, 0.5, false, 0.072, 0, 1);
    expect(Math.abs(f50 - 1.8)).toBeLessThan(1e-9);
    const f70 = polymarketFillFee(100, 0.7, false, 0.072, 0, 1);
    expect(f70).toBeLessThan(f50);
    expect(Math.abs(f70 - 1.512)).toBeLessThan(1e-6);
    expect(polymarketFillFee(100, 0.5, true, 0.072, 0, 1)).toBe(0);
  });
});
