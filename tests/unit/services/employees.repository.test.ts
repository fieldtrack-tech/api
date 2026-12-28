import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  type QueryCall = { table: string; operations: Array<[string, ...unknown[]]> };
  type Response = Record<string, unknown> | ((query: QueryCall) => Record<string, unknown>);
  const state: {
    responses: Record<string, Response[]>;
    queries: QueryCall[];
  } = { responses: {}, queries: [] };

  const createQuery = (table: string) => {
    const call: QueryCall = { table, operations: [] };
    state.queries.push(call);
    const response = state.responses[table]?.shift() ?? { data: [], error: null };
    const builder: Record<string, unknown> = {};
    const chain = (method: string) => vi.fn((...args: unknown[]) => {
      call.operations.push([method, ...args]);
      return builder;
    });

    for (const method of ["select", "eq", "ilike", "gte", "order", "range"]) {
      builder[method] = chain(method);
    }
    builder.single = vi.fn(async () => typeof response === "function" ? response(call) : response);
    builder.maybeSingle = vi.fn(async () => typeof response === "function" ? response(call) : response);
    builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(typeof response === "function" ? response(call) : response).then(resolve, reject);
    return builder;
  };

  return { state, createQuery };
});

vi.mock("../../../src/config/supabase.js", () => ({
  supabaseServiceClient: {
    from: vi.fn((table: string) => db.createQuery(table)),
    rpc: vi.fn(),
  },
}));

import { employeesRepository } from "../../../src/modules/employees/employees.repository.js";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const EMPLOYEE_ID = "22222222-2222-4222-8222-222222222222";
const request = { organizationId: ORG_ID } as never;

const employee = {
  id: EMPLOYEE_ID,
  organization_id: ORG_ID,
  user_id: null,
  name: "Target Employee",
  employee_code: "EMP1",
  employee_number: 1,
  phone: null,
  is_active: true,
  last_activity_at: null,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
};

describe("employees repository corrections", () => {
  beforeEach(() => {
    db.state.responses = {};
    db.state.queries.length = 0;
  });

  it("uses exact session counts and the declared daily metric columns in profiles", async () => {
    db.state.responses.employees = [{ data: employee, error: null }];
    db.state.responses.employee_last_state = [{
      data: { is_checked_in: true, last_check_in_at: "2026-12-21T08:00:00.000Z" },
      error: null,
    }];
    db.state.responses.attendance_sessions = [
      { data: [{ id: "recent-session" }], count: 137, error: null },
    ];
    db.state.responses.employee_daily_metrics = [{
      data: [
        { distance_km: "1.25", duration_seconds: "40" },
        { distance_km: "0.5", duration_seconds: "5" },
      ],
      error: null,
    }];
    db.state.responses.expenses = [
      { data: [{ id: "recent-expense" }], count: 11, error: null },
      { data: null, count: 6, error: null },
    ];

    const profile = await employeesRepository.getEmployeeProfile(request, EMPLOYEE_ID);
    expect(profile?.recentSessions).toEqual([{ id: "recent-session" }]);
    expect(profile?.expenses).toEqual([{ id: "recent-expense" }]);
    const lists = db.state.queries.filter((query) =>
      query.operations.some(([method, from, to]) => method === "range" && from === 0 && to === 9),
    );
    expect(lists).toHaveLength(2);
    for (const list of lists) {
      expect(list.operations).toContainEqual(["select", expect.any(String), { count: "exact" }]);
      expect(list.operations).toContainEqual(["eq", "organization_id", ORG_ID]);
    }

    expect(profile?.summary).toEqual({
      totalSessions: 137,
      totalDistanceKm: 1.75,
      totalDurationSeconds: 45,
      expensesSubmitted: 11,
      expensesApproved: 6,
    });
    const metricSelect = db.state.queries
      .find((query) => query.table === "employee_daily_metrics")
      ?.operations.find(([method]) => method === "select");
    expect(metricSelect?.[1]).toBe("distance_km, duration_seconds");
  });

  it("includes profile totals from every daily-metric page", async () => {
    const sourceMetrics = Array.from({ length: 1_001 }, () => ({
      distance_km: "0.5",
      duration_seconds: "60",
    }));
    db.state.responses.employees = [{ data: employee, error: null }];
    db.state.responses.employee_last_state = [{ data: null, error: null }];
    db.state.responses.attendance_sessions = [
      { data: [], count: 1_001, error: null },
    ];
    db.state.responses.employee_daily_metrics = [(query) => {
      const ranges = query.operations.filter(([method]) => method === "range");
      const lastRange = ranges[ranges.length - 1];
      const from = Number(lastRange?.[1] ?? 0);
      const to = Number(lastRange?.[2] ?? sourceMetrics.length - 1);
      return { data: sourceMetrics.slice(from, to + 1), error: null };
    }];
    db.state.responses.expenses = [
      { data: [], count: 0, error: null },
      { data: null, count: 0, error: null },
    ];

    const profile = await employeesRepository.getEmployeeProfile(request, EMPLOYEE_ID);

    expect(profile?.summary.totalDistanceKm).toBe(500.5);
    expect(profile?.summary.totalDurationSeconds).toBe(60_060);
    expect(db.state.queries.find((query) => query.table === "employee_daily_metrics")?.operations)
      .toContainEqual(["range", 1_000, 1_499]);
  });

  it("distinguishes a failed employee lookup from a missing profile", async () => {
    db.state.responses.employees = [{ data: null, error: { message: "unavailable" } }];
    await expect(employeesRepository.getEmployeeProfile(request, EMPLOYEE_ID))
      .rejects.toThrow("Failed to fetch employee: unavailable");
    expect(db.state.queries).toHaveLength(1);
  });

  it("surfaces metric query failures instead of returning false zero totals", async () => {
    db.state.responses.employees = [{ data: employee, error: null }];
    db.state.responses.employee_last_state = [{ data: null, error: null }];
    db.state.responses.attendance_sessions = [{ data: null, count: 1, error: null }];
    db.state.responses.employee_daily_metrics = [{
      data: null,
      error: { message: "daily metrics unavailable" },
    }];

    await expect(employeesRepository.getEmployeeProfile(request, EMPLOYEE_ID))
      .rejects.toThrow("Failed to fetch employee metrics: daily metrics unavailable");
  });

  it("searches and filters segment employees before the requested page is returned", async () => {
    const sourceRows = Array.from({ length: 21 }, (_, index) => ({
      is_checked_in: true,
      last_check_in_at: `2026-12-21T08:${String(index).padStart(2, "0")}:00.000Z`,
      last_check_out_at: null,
      last_latitude: null,
      last_longitude: null,
      last_location_at: null,
      updated_at: "2026-12-21T08:00:00.000Z",
      employees: {
        ...employee,
        id: `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`,
        name: index === 20 ? "Target Employee" : `Other Employee ${index}`,
      },
    }));

    db.state.responses.employee_last_state = [(query) => {
      const matches = sourceRows.filter((row) => query.operations.some(([method, column, value]) =>
        method === "eq" && column === "is_checked_in" && value === true,
      ) && query.operations.some(([method, column, value]) =>
        method === "eq" && column === "employees.is_active" && value === true,
      ) && query.operations.some(([method, column, value]) =>
        method === "ilike" && column === "employees.name" &&
        row.employees.name.toLowerCase().includes(String(value).toLowerCase().replaceAll("%", "")),
      ));
      const range = query.operations.find(([method]) => method === "range");
      const from = Number(range?.[1] ?? 0);
      const to = Number(range?.[2] ?? matches.length - 1);
      return { data: matches.slice(from, to + 1), count: matches.length, error: null };
    }];

    const result = await employeesRepository.listWithLastStateBySegment(request, {
      page: 1,
      limit: 10,
      active: "true",
      search: "Target",
      segment: "active",
    });

    expect(result.total).toBe(1);
    expect(result.data.map((row) => row.name)).toEqual(["Target Employee"]);
    const query = db.state.queries[0];
    expect(query.operations).toContainEqual(["eq", "employees.is_active", true]);
    expect(query.operations).toContainEqual(["ilike", "employees.name", "%Target%"]);
  });
});
