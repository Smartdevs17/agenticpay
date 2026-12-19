/**
 * Incremental memoization cache for agent handshake verification (#1800).
 */

export interface AgentHandshake {
  agentId: string;
  keyVersion: number;
  capabilitiesHash: string;
  verifiedAtMs: number;
}

export class IncrementalHandshakeCache {
  private entries = new Map<string, AgentHandshake>();
  private hits = 0;
  private misses = 0;

  getOrCompute(
    agentId: string,
    keyVersion: number,
    capabilitiesHash: string,
    compute: () => AgentHandshake,
  ): AgentHandshake {
    const existing = this.entries.get(agentId);
    if (
      existing &&
      existing.keyVersion === keyVersion &&
      existing.capabilitiesHash === capabilitiesHash
    ) {
      this.hits += 1;
      return existing;
    }
    this.misses += 1;
    const next = compute();
    this.entries.set(agentId, next);
    return next;
  }

  invalidate(agentId: string): boolean {
    return this.entries.delete(agentId);
  }

  stats(): { hits: number; misses: number; size: number } {
    return { hits: this.hits, misses: this.misses, size: this.entries.size };
  }
}
