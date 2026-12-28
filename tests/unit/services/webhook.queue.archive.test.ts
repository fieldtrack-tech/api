import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  archiveResult: { error: null as null | { message: string } },
  liveJob: { remove: vi.fn(async () => undefined) },
  dlq: { getJob: vi.fn(async () => mocks.liveJob) },
  insertAuditRecord: vi.fn(async () => undefined),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn(class {
    constructor() {
      Object.assign(this, mocks.dlq);
    }
  }),
}));
vi.mock("../../../src/config/redis.js", () => ({
  getRedisConnectionOptions: vi.fn(() => ({})),
}));
vi.mock("../../../src/config/env.js", () => ({
  env: { MAX_QUEUE_DEPTH: 1000, WEBHOOK_DLQ_RETENTION_DAYS: 30, WEBHOOK_DLQ_MAX_SIZE: 1000 },
}));
vi.mock("../../../src/config/supabase.js", () => ({
  supabaseServiceClient: {
    from: vi.fn(() => ({ upsert: vi.fn(async () => mocks.archiveResult) })),
  },
}));
vi.mock("../../../src/utils/audit.js", () => ({
  insertAuditRecord: mocks.insertAuditRecord,
}));

import { _archiveAndRemoveDlqJob } from "../../../src/workers/webhook.queue.js";

const job = {
  id: "dlq-delivery-1",
  timestamp: 1_798_000_000_000,
  data: {
    delivery_id: "delivery-1",
    webhook_id: "webhook-1",
    event_id: "event-1",
    url: "https://example.invalid/hook",
    secret: "test-secret",
    attempt_number: 5,
  },
};

describe("webhook DLQ archive acknowledgement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.archiveResult.error = null;
    mocks.dlq.getJob.mockResolvedValue(mocks.liveJob);
    mocks.insertAuditRecord.mockResolvedValue(undefined);
  });

  it("retains the dead-letter item when the archive upsert returns a database error", async () => {
    mocks.archiveResult.error = { message: "archive unavailable" };

    await expect(_archiveAndRemoveDlqJob(job, "retention_policy"))
      .rejects.toThrow("Failed to archive webhook DLQ job: archive unavailable");

    expect(mocks.insertAuditRecord).not.toHaveBeenCalled();
    expect(mocks.dlq.getJob).not.toHaveBeenCalled();
    expect(mocks.liveJob.remove).not.toHaveBeenCalled();
  });

  it("retains the dead-letter item when durable audit evidence cannot be written", async () => {
    mocks.insertAuditRecord.mockRejectedValue(new Error("audit unavailable"));

    await expect(_archiveAndRemoveDlqJob(job, "retention_policy"))
      .rejects.toThrow("audit unavailable");

    expect(mocks.dlq.getJob).not.toHaveBeenCalled();
    expect(mocks.liveJob.remove).not.toHaveBeenCalled();
  });

  it("audits idempotently before removing the retained job", async () => {
    await _archiveAndRemoveDlqJob(job, "retention_policy");

    expect(mocks.insertAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "WEBHOOK_DLQ_DELETED",
        idempotency_key: `webhook-dlq-archive:${job.id}:${job.timestamp}`,
      }),
      { throwOnError: true },
    );
    expect(mocks.liveJob.remove).toHaveBeenCalledOnce();
  });
});
