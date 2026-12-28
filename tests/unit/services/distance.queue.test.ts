import { beforeEach, describe, expect, it, vi } from "vitest";

const queues = vi.hoisted(() => ({
  main: {
    getJob: vi.fn(),
    getWaitingCount: vi.fn(),
    getDelayedCount: vi.fn(),
    add: vi.fn(),
  },
  deadLetter: {
    getJobs: vi.fn(),
  },
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn(class {
    constructor(name: string) {
      Object.assign(this, name === "distance-engine" ? queues.main : queues.deadLetter);
    }
  }),
}));
vi.mock("../../../src/config/redis.js", () => ({
  getRedisConnectionOptions: vi.fn(() => ({})),
}));
vi.mock("../../../src/config/env.js", () => ({
  env: { MAX_QUEUE_DEPTH: 1000 },
}));
vi.mock("../../../src/plugins/prometheus.js", () => ({
  queueOverloadEventsTotal: { labels: vi.fn(() => ({ inc: vi.fn() })) },
}));

import { enqueueDistanceJob, replayDistanceDeadLetter } from "../../../src/workers/distance.queue.js";

describe("distance queue replay safety", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queues.main.getJob.mockResolvedValue(null);
    queues.main.getWaitingCount.mockResolvedValue(0);
    queues.main.getDelayedCount.mockResolvedValue(0);
    queues.main.add.mockResolvedValue({ getState: async () => "waiting" });
    queues.deadLetter.getJobs.mockResolvedValue([]);
  });

  it("accepts a fast completion auto-removed before the state check", async () => {
    queues.main.add.mockResolvedValue({ getState: async () => "unknown" });
    await enqueueDistanceJob("fast");
    expect(queues.main.add).toHaveBeenCalledOnce();
  });

  it("detects a failed duplicate racing with enqueue", async () => {
    queues.main.add.mockResolvedValue({ getState: async () => "failed" });
    await expect(enqueueDistanceJob("duplicate")).rejects.toThrow(/not schedulable after enqueue/);
  });

  it("explicitly retries a retained failed main-queue job", async () => {
    let state = "failed";
    const failedJob = {
      getState: vi.fn(async () => state),
      retry: vi.fn(async () => { state = "waiting"; }),
      remove: vi.fn(),
    };
    queues.main.getJob.mockResolvedValue(failedJob);

    await enqueueDistanceJob("session-1");

    expect(failedJob.retry).toHaveBeenCalledWith("failed");
    expect(await failedJob.getState()).toBe("waiting");
    expect(queues.main.add).not.toHaveBeenCalled();
  });

  it("does not acknowledge a dead-letter record when the retained job stays failed", async () => {
    const failedJob = {
      getState: vi.fn().mockResolvedValue("failed"),
      retry: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn(),
    };
    const deadLetterJob = {
      id: "dead-1",
      data: { originalData: { sessionId: "session-1" } },
      remove: vi.fn().mockResolvedValue(undefined),
    };
    queues.main.getJob.mockResolvedValue(failedJob);
    queues.deadLetter.getJobs.mockResolvedValue([deadLetterJob]);

    await expect(replayDistanceDeadLetter()).rejects.toThrow(/not schedulable after retry/);

    expect(failedJob.retry).toHaveBeenCalledOnce();
    expect(deadLetterJob.remove).not.toHaveBeenCalled();
  });
});
