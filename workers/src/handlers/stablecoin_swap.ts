import { CoveringSwapIndex, type SwapPoolQuote } from "../../../contracts/escrow/stablecoin_swap";

export function handleStablecoinSwapLookup(
  index: CoveringSwapIndex,
  baseAsset: string,
  quoteAsset: string,
  minLiquidity = 0n,
): SwapPoolQuote | null {
  return index.bestQuote(baseAsset, quoteAsset, minLiquidity);
}
