import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const state: {
    rows: Record<string, Array<Record<string, unknown>>>;
    ranges: Array<{ table: string; from: number; to: number }>;
  } = { rows: {}, ranges: [] };
  const createQuery = (table: string) => {
    let from = 0;
    let to = Number.MAX_SAFE_INTEGER;
    const builder: Record<string, unknown> = {};
    for (const method of ["select", "eq", "order", "gte", "lte"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.range = vi.fn((first: number, last: number) => {
      from = first;
      to = last;
      state.ranges.push({ table, from: first, to: last });
      return builder;
    });
    builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve({ data: (state.rows[table] ?? []).slice(from, to + 1), error: null })
        .then(resolve, reject);
    return builder;
  };
  return { state, createQuery };
});

vi.mock("../../../src/config/supabase.js", () => ({
  supabaseServiceClient: { from: vi.fn((table: string) => db.createQuery(table)) },
}));

import { analyticsRepository } from "../../../src/modules/analytics/analytics.repository.js";

describe("analytics exhaustive pagination", () => {
  beforeEach(() => {
    db.state.ranges.length = 0;
    db.state.rows = {};
  });

  it("reads history and sums metrics across every page beyond 1,000 rows", async () => {
    db.state.rows.attendance_sessions = Array.from({ length: 1_201 }, (_, index) => ({
      id: `session-${index}`,
      employee_id: "employee-1",
      total_distance_km: 1,
      total_duration_seconds: 60,
    }));
    db.state.rows.employee_daily_metrics = Array.from({ length: 1_001 }, () => ({
      employee_id: "employee-1",
      distance_km: 2,
      duration_seconds: 60,
      sessions: 1,
      expenses_count: 0,
      expenses_amount: 0,
    }));

    const request = { organizationId: "11111111-1111-4111-8111-111111111111" } as never;
    const sessions = await analyticsRepository.getSessionsInRange(request, undefined, undefined);
    const metrics = await analyticsRepository.getEmployeeMetricsAggregated(request, undefined, undefined);

    expect(sessions).toHaveLength(1_201);
    expect(metrics).toEqual([expect.objectContaining({
      employee_id: "employee-1",
      total_sessions: 1_001,
      total_distance: 2_002,
      total_duration: 60_060,
    })]);
    expect(db.state.ranges).toEqual([
      { table: "attendance_sessions", from: 0, to: 499 },
      { table: "attendance_sessions", from: 500, to: 999 },
      { table: "attendance_sessions", from: 1_000, to: 1_499 },
      { table: "employee_daily_metrics", from: 0, to: 499 },
      { table: "employee_daily_metrics", from: 500, to: 999 },
      { table: "employee_daily_metrics", from: 1_000, to: 1_499 },
    ]);
  });
});
