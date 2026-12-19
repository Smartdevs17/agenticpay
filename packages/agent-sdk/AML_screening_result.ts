/**
 * Precomputed AML screening result with per-block memoization (#1801).
 */

export interface AmlScreeningResult {
  address: string;
  blockNumber: number;
  riskScore: number;
  flagged: boolean;
  reason?: string;
}

export interface AmlScreeningMetrics {
  hits: number;
  misses: number;
  evictions: number;
}

export class PerBlockAmlMemoizer {
  private currentBlock = -1;
  private cache = new Map<string, AmlScreeningResult>();
  private metrics: AmlScreeningMetrics = { hits: 0, misses: 0, evictions: 0 };

  constructor(private readonly evaluator: (address: string, blockNumber: number) => Promise<AmlScreeningResult> | AmlScreeningResult) {}

  async screen(address: string, blockNumber: number): Promise<AmlScreeningResult> {
    if (!address) throw new Error("AML screening requires a non-empty address");
    if (blockNumber !== this.currentBlock) {
      this.metrics.evictions += this.cache.size;
      this.cache.clear();
      this.currentBlock = blockNumber;
    }

    const cached = this.cache.get(address);
    if (cached) {
      this.metrics.hits += 1;
      return cached;
    }

    this.metrics.misses += 1;
    const result = await this.evaluator(address, blockNumber);
    this.cache.set(address, result);
    return result;
  }

  getMetrics(): AmlScreeningMetrics {
    return { ...this.metrics };
  }
}
