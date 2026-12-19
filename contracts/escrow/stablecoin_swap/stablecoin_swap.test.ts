import { describe, expect, it } from "vitest";
import { CoveringSwapIndex } from "./index";

describe("CoveringSwapIndex (#1798)", () => {
  it("returns precomputed best quote for asset pair respecting minLiquidity", () => {
    const index = new CoveringSwapIndex();
    index.upsert({
      poolId: "pool-thin",
      baseAsset: "USDC",
      quoteAsset: "EURC",
      rateBps: 9300,
      feeBps: 5,
      liquidity: 100n,
    });
    index.upsert({
      poolId: "pool-deep",
      baseAsset: "USDC",
      quoteAsset: "EURC",
      rateBps: 9280,
      feeBps: 5,
      liquidity: 50_000n,
    });

    expect(index.bestQuote("USDC", "EURC", 1_000n)?.poolId).toBe("pool-deep");
    expect(index.bestQuote("USDC", "EURC", 100_000n)).toBeNull();
  });
});
