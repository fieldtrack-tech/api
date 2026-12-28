import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const state: {
    rows: Array<Record<string, unknown>>;
    ranges: Array<[number, number]>;
    filterEmployeeId: string | undefined;
  } = { rows: [], ranges: [], filterEmployeeId: undefined };

  const createQuery = () => {
    let range: [number, number] = [0, Number.MAX_SAFE_INTEGER];
    let employeeId: string | undefined;
    const builder: Record<string, unknown> = {};
    for (const method of ["select", "order"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.eq = vi.fn((column: string, value: string) => {
      if (column === "employee_id") employeeId = value;
      return builder;
    });
    builder.range = vi.fn((from: number, to: number) => {
      range = [from, to];
      state.ranges.push(range);
      return builder;
    });
    builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
      const rows = employeeId
        ? state.rows.filter((row) => row.employee_id === employeeId)
        : state.rows;
      return Promise.resolve({
        data: rows.slice(range[0], range[1] + 1),
        error: null,
      }).then(resolve, reject);
    };
    return builder;
  };

  return { state, createQuery };
});

vi.mock("../../../src/config/supabase.js", () => ({
  supabaseServiceClient: { from: vi.fn(() => db.createQuery()) },
}));

import { expensesRepository } from "../../../src/modules/expenses/expenses.repository.js";

describe("expense CSV export repository pagination", () => {
  beforeEach(() => {
    db.state.ranges.length = 0;
    db.state.filterEmployeeId = undefined;
    db.state.rows = Array.from({ length: 1_101 }, (_, index) => ({
      id: `expense-${String(index).padStart(4, "0")}`,
      employee_id: "employee-1",
      amount: index + 1,
      description: `expense ${index}`,
      submitted_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      employees: { name: "Employee One", employee_code: "EMP1" },
    }));
  });

  it("reads every matching row in stable 500-row chunks beyond the public 100-row cap", async () => {
    const rows = await expensesRepository.findAllExpensesByOrg(
      { organizationId: "11111111-1111-4111-8111-111111111111" } as never,
    );

    expect(rows).toHaveLength(1_101);
    expect(rows[0]?.employee_name).toBe("Employee One");
    expect(rows[1_100]?.id).toBe("expense-1100");
    expect(db.state.ranges).toEqual([[0, 499], [500, 999], [1_000, 1_499]]);
  });
});
