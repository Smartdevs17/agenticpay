import { describe, expect, it, vi } from "vitest";
import { PerBlockAmlMemoizer } from "./AML_screening_result";

describe("PerBlockAmlMemoizer (#1801)", () => {
  it("memoizes screening results within the same block and invalidates on new block", async () => {
    const evaluator = vi.fn(async (address: string, blockNumber: number) => ({
      address,
      blockNumber,
      riskScore: 10,
      flagged: false,
    }));
    const memoizer = new PerBlockAmlMemoizer(evaluator);

    const first = await memoizer.screen("GABC", 100);
    const second = await memoizer.screen("GABC", 100);
    expect(first).toEqual(second);
    expect(evaluator).toHaveBeenCalledTimes(1);

    await memoizer.screen("GABC", 101);
    expect(evaluator).toHaveBeenCalledTimes(2);
    expect(memoizer.getMetrics()).toEqual({ hits: 1, misses: 2, evictions: 1 });
  });
});
