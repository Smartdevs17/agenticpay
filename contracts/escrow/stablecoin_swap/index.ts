/**
 * Precomputed stablecoin swap routes with covering indexes (#1798).
 */

export interface SwapPoolQuote {
  poolId: string;
  baseAsset: string;
  quoteAsset: string;
  rateBps: number;
  feeBps: number;
  liquidity: bigint;
}

export class CoveringSwapIndex {
  private readonly byPair = new Map<string, SwapPoolQuote[]>();

  private key(baseAsset: string, quoteAsset: string): string {
    return `${baseAsset.toUpperCase()}->${quoteAsset.toUpperCase()}`;
  }

  upsert(quote: SwapPoolQuote): void {
    const k = this.key(quote.baseAsset, quote.quoteAsset);
    const list = (this.byPair.get(k) ?? []).filter((q) => q.poolId !== quote.poolId);
    list.push(quote);
    list.sort((a, b) => b.rateBps - a.feeBps - (a.rateBps - b.feeBps));
    this.byPair.set(k, list);
  }

  bestQuote(baseAsset: string, quoteAsset: string, minLiquidity = 0n): SwapPoolQuote | null {
    const list = this.byPair.get(this.key(baseAsset, quoteAsset)) ?? [];
    return list.find((q) => q.liquidity >= minLiquidity) ?? null;
  }
}
