/**
 * Plan-DSL coalesced session refresh primitive (#1797).
 */

export interface CoalescedWriteMetrics {
  inFlightCoalesced: number;
  serverWrites: number;
}

export function createSessionRefreshCoalescer<T>() {
  const inFlight = new Map<string, Promise<T>>();
  const metrics: CoalescedWriteMetrics = {
    inFlightCoalesced: 0,
    serverWrites: 0,
  };

  async function refresh(sessionId: string, writer: () => Promise<T>): Promise<T> {
    const existing = inFlight.get(sessionId);
    if (existing) {
      metrics.inFlightCoalesced += 1;
      return existing;
    }

    const promise = (async () => {
      try {
        metrics.serverWrites += 1;
        return await writer();
      } finally {
        inFlight.delete(sessionId);
      }
    })();

    inFlight.set(sessionId, promise);
    return promise;
  }

  return {
    refresh,
    getMetrics: (): CoalescedWriteMetrics => ({ ...metrics }),
  };
}
