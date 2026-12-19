import { describe, expect, it, vi } from "vitest";
import { IncrementalHandshakeCache } from "./agent_handshake";

describe("IncrementalHandshakeCache (#1800)", () => {
  it("reuses verified handshakes until keyVersion or capabilitiesHash changes", () => {
    const cache = new IncrementalHandshakeCache();
    const compute = vi.fn((keyVersion = 1) => ({
      agentId: "agent-1",
      keyVersion,
      capabilitiesHash: "cap-v1",
      verifiedAtMs: 1000,
    }));

    cache.getOrCompute("agent-1", 1, "cap-v1", () => compute(1));
    cache.getOrCompute("agent-1", 1, "cap-v1", () => compute(1));
    expect(compute).toHaveBeenCalledTimes(1);

    cache.getOrCompute("agent-1", 2, "cap-v1", () => compute(2));
    expect(compute).toHaveBeenCalledTimes(2);
    expect(cache.stats()).toEqual({ hits: 1, misses: 2, size: 1 });
  });
});
