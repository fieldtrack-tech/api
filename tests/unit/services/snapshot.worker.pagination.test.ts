import { beforeEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => {
  const state: {
    rows: Record<string, Array<Record<string, unknown>>>;
    ranges: Array<{ table: string; from: number; to: number }>;
    writes: Array<Record<string, unknown>>;
    processor: ((job: Record<string, unknown>) => Promise<void>) | null;
  } = { rows: {}, ranges: [], writes: [], processor: null };

  const createQuery = (table: string) => {
    let from = 0;
    let to = Number.MAX_SAFE_INTEGER;
    const builder: Record<string, unknown> = {};
    for (const method of ["select", "eq", "order"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.range = vi.fn((first: number, last: number) => {
      from = first;
      to = last;
      state.ranges.push({ table, from, to });
      return builder;
    });
    builder.upsert = vi.fn(async (row: Record<string, unknown>) => {
      state.writes.push(row);
      return { error: null };
    });
    builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve({ data: (state.rows[table] ?? []).slice(from, to + 1), error: null })
        .then(resolve, reject);
    return builder;
  };

  return { state, createQuery };
});

vi.mock("bullmq", () => ({
  Worker: class {
    constructor(_queue: string, processor: (job: Record<string, unknown>) => Promise<void>) {
      testState.state.processor = processor;
    }
    on() { return this; }
  },
}));

vi.mock("../../../src/config/supabase.js", () => ({
  supabaseServiceClient: {
    from: vi.fn((table: string) => testState.createQuery(table)),
    rpc: vi.fn().mockResolvedValue({ error: null }),
  },
}));

vi.mock("../../../src/config/redis.js", () => ({
  redisConnectionOptions: { host: "localhost", port: 6379, maxRetriesPerRequest: null },
}));

vi.mock("../../../src/workers/snapshot.queue.js", () => ({
  moveSnapshotToDeadLetter: vi.fn().mockResolvedValue(undefined),
}));

import { startSnapshotWorker } from "../../../src/workers/snapshot.worker.js";

describe("snapshot worker exhaustive aggregation", () => {
  beforeEach(() => {
    testState.state.rows = {
      employee_daily_metrics: Array.from({ length: 1_001 }, () => ({
        sessions: 1,
        distance_km: 0.1,
        duration_seconds: 60,
      })),
      expenses: Array.from({ length: 1_001 }, () => ({ amount: 2 })),
    };
    testState.state.ranges.length = 0;
    testState.state.writes.length = 0;
    testState.state.processor = null;
  });

  it("recomputes lifetime totals from every source page", async () => {
    startSnapshotWorker({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never);
    const processor = testState.state.processor;
    expect(processor).not.toBeNull();

    await processor!({
      id: "check-in-job",
      attemptsMade: 0,
      opts: { attempts: 5 },
      data: {
        type: "CHECK_IN",
        employeeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        organizationId: "11111111-1111-4111-8111-111111111111",
      },
    });

    expect(testState.state.writes[0]).toMatchObject({
      total_sessions: 1_001,
      total_distance: 100.1,
      total_expenses: 2_002,
    });
    expect(testState.state.ranges).toHaveLength(6);
    expect(testState.state.ranges).toContainEqual({ table: "employee_daily_metrics", from: 1_000, to: 1_499 });
    expect(testState.state.ranges).toContainEqual({ table: "expenses", from: 1_000, to: 1_499 });
  });
});
