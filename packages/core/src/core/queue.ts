/**
 * Manages Steering (mid-turn interruption/redirection) and Follow-up (post-turn continuation)
 * instruction queues for AgentRuntime.
 */
export class AgentControlQueue {
  private readonly steering: string[] = [];
  private readonly followUps: string[] = [];

  enqueueSteer(text: string): void {
    const trimmed = text.trim();
    if (trimmed) {
      this.steering.push(trimmed);
    }
  }

  hasSteer(): boolean {
    return this.steering.length > 0;
  }

  /** Drains and merges all pending steering messages into a single instruction string. */
  drainSteer(): string | undefined {
    if (this.steering.length === 0) {
      return undefined;
    }
    return this.steering.splice(0).join("\n");
  }

  enqueueFollowUp(text: string): void {
    const trimmed = text.trim();
    if (trimmed) {
      this.followUps.push(trimmed);
    }
  }

  dequeueFollowUp(): string | undefined {
    return this.followUps.shift();
  }

  hasFollowUp(): boolean {
    return this.followUps.length > 0;
  }

  clear(): void {
    this.steering.length = 0;
    this.followUps.length = 0;
  }
}
