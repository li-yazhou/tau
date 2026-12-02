import { describe, expect, it } from "vitest";
import { AgentControlQueue } from "../src/core/queue.js";

describe("AgentControlQueue", () => {
  it("merges pending steering messages on drain and preserves FIFO follow-ups", () => {
    const queue = new AgentControlQueue();
    queue.enqueueSteer("   ");
    expect(queue.hasSteer()).toBe(false);

    queue.enqueueSteer("first steer");
    queue.enqueueSteer("second steer");
    expect(queue.hasSteer()).toBe(true);
    expect(queue.drainSteer()).toBe("first steer\nsecond steer");
    expect(queue.drainSteer()).toBeUndefined();

    queue.enqueueFollowUp("next step 1");
    queue.enqueueFollowUp("next step 2");
    expect(queue.dequeueFollowUp()).toBe("next step 1");
    expect(queue.dequeueFollowUp()).toBe("next step 2");
    expect(queue.dequeueFollowUp()).toBeUndefined();
  });
});
