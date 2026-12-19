import { describe, expect, it, vi } from "vitest";
import { PubSubBackoffPolicy } from "./index";

describe("PubSubBackoffPolicy (#1794)", () => {
  it("expands on failure and shrinks on pub-sub success events", () => {
    const policy = new PubSubBackoffPolicy(100, 10_000);
    const listener = vi.fn();
    policy.subscribe(listener);

    policy.publish({ type: "failure" });
    expect(policy.getState().currentDelayMs).toBe(200);

    policy.publish({ type: "failure" });
    expect(policy.getState().currentDelayMs).toBe(400);

    policy.publish({ type: "success" });
    expect(policy.getState().currentDelayMs).toBe(200);
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
