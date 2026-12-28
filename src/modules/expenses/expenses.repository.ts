import { supabaseServiceClient as supabase } from "../../config/supabase.js";
import { orgTable } from "../../db/query.js";
import { applyPagination } from "../../utils/pagination.js";
import { fetchAllPages } from "../../utils/exhaustive-pagination.js";
import type { FastifyRequest } from "fastify";
import type { Expense, ExpenseStatus, CreateExpenseBody } from "./expenses.schema.js";
import type { EmployeeExpenseSummary } from "../../types/shared.js";
import { BadRequestError, ExpenseAlreadyReviewed, NotFoundError } from "../../utils/errors.js";

/** Enriched expense returned by list queries — adds employee code and name. */
export type EnrichedExpense = Expense & {
  employee_code: string | null;
  employee_name: string | null;
};

/** Columns always selected for a single expense row (no join). */
const EXPENSE_COLS = "id, organization_id, employee_id, amount, description, status, receipt_url, submitted_at, reviewed_at, reviewed_by, created_at, updated_at";

/** Columns selected when joining employees for enriched responses. */
const EXPENSE_ENRICHED_COLS = `${EXPENSE_COLS}, employees!expenses_employee_id_fkey(name, employee_code)`;

function flattenEmployee(row: Record<string, unknown>): EnrichedExpense {
  const emp = row.employees as { name?: string; employee_code?: string } | null;
  const { employees: _, ...rest } = row;
  return {
    ...rest,
    employee_name: emp?.name ?? null,
    employee_code: emp?.employee_code ?? null,
  } as EnrichedExpense;
}
export const expensesRepository = {
  async createExpense(
    request: FastifyRequest,
    employeeId: string,
    body: CreateExpenseBody,
  ): Promise<{ expense: Expense; created: boolean }> {
    const now = new Date().toISOString();

    const { data, error } = await supabase
      .from("expenses")
      .insert({
        organization_id: request.organizationId,
        employee_id: employeeId,
        amount: body.amount,
        description: body.description,
        receipt_url: body.receipt_url ?? null,
        idempotency_key: body.idempotency_key ?? null,
        status: "PENDING",
        submitted_at: now,
      })
      .select(EXPENSE_COLS)
      .single();

    if (error) {
      if (error.code === "23505" && body.idempotency_key) {
        const prior = await orgTable(request, "expenses").select(EXPENSE_COLS)
          .eq("employee_id", employeeId).eq("idempotency_key", body.idempotency_key).maybeSingle();
        if (prior.error) throw new Error(`Failed to retrieve expense submission: ${prior.error.message}`);
        if (prior.data) {
          const expense = prior.data as Expense;
          if (Number(expense.amount) !== body.amount || expense.description !== body.description ||
            expense.receipt_url !== (body.receipt_url ?? null)) {
            throw new BadRequestError("This idempotency key was already used for a different expense.", "EXPENSE_KEY_CONFLICT");
          }
          return { expense, created: false };
        }
      }
      throw new Error(`Failed to create expense: ${error.message}`);
    }
    return { expense: data as Expense, created: true };
  },

  async findExpenseById(
    request: FastifyRequest,
    expenseId: string,
  ): Promise<Expense | null> {
    const { data, error } = await orgTable(request, "expenses")
      .select(EXPENSE_COLS)
      .eq("id", expenseId)
      .single();

    if (error && error.code === "PGRST116") return null;
    if (error) {
      throw new Error(`Failed to fetch expense: ${error.message}`);
    }
    return data as Expense;
  },

  async findExpensesByUser(
    request: FastifyRequest,
    employeeId: string,
    page: number,
    limit: number,
    status: string = "all",
  ): Promise<{ data: EnrichedExpense[]; total: number }> {
    // Phase 30: removed employees join (caller already knows their own identity).
    // count:"estimated" eliminates the shadow SELECT COUNT(*) on every list call.
    // Index idx_expenses_org_emp_submitted (org_id, emp_id, submitted_at DESC)
    // covers both the WHERE clause and the ORDER BY in a single index scan.
    let query = orgTable(request, "expenses")
      .select(EXPENSE_COLS, { count: "estimated" })
      .eq("employee_id", employeeId);

    if (status !== "all") {
      if (status === "processed") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        query = (query as any).in("status", ["APPROVED", "REJECTED"]);
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        query = (query as any).eq("status", status);
      }
    }

    const { data, error, count } = await applyPagination(
      query.order("submitted_at", { ascending: false }),
      page,
      limit,
    );

    if (error) {
      throw new Error(`Failed to fetch user expenses: ${error.message}`);
    }
    return {
      data: ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
        ...(row as Expense),
        employee_name: null,
        employee_code: null,
      })),
      total: count ?? 0,
    };
  },

  async findExpensesByOrg(
    request: FastifyRequest,
    page: number,
    limit: number,
    employeeId?: string,
    status?: string,
  ): Promise<{ data: EnrichedExpense[]; total: number }> {
    // Phase 30: count:"estimated" eliminates the shadow SELECT COUNT(*) query.
    // idx_expenses_org_submitted_desc (org_id, submitted_at DESC) covers the
    // org-wide list; idx_expenses_org_emp_submitted covers the per-employee filter.
    let baseQuery = orgTable(request, "expenses")
      .select(EXPENSE_ENRICHED_COLS, { count: "estimated" })
      .order("submitted_at", { ascending: false })
      .order("id", { ascending: false });

    if (employeeId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      baseQuery = (baseQuery as any).eq("employee_id", employeeId);
    }

    if (status && status !== "all") {
      if (status === "processed") {
        // "processed" = APPROVED + REJECTED (everything that is not PENDING)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        baseQuery = (baseQuery as any).in("status", ["APPROVED", "REJECTED"]);
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        baseQuery = (baseQuery as any).eq("status", status);
      }
    }

    const { data, error, count } = await applyPagination(baseQuery, page, limit);

    if (error) {
      throw new Error(`Failed to fetch org expenses: ${error.message}`);
    }
    return {
      data: ((data ?? []) as Array<Record<string, unknown>>).map(flattenEmployee),
      total: count ?? 0,
    };
  },

  /** Exhaustive internal read for CSV export; never uses the public page cap. */
  async findAllExpensesByOrg(
    request: FastifyRequest,
    employeeId?: string,
  ): Promise<EnrichedExpense[]> {
    let query = orgTable(request, "expenses")
      .select(EXPENSE_ENRICHED_COLS)
      .order("submitted_at", { ascending: false })
      .order("id", { ascending: false });
    if (employeeId) query = query.eq("employee_id", employeeId);
    const rows = await fetchAllPages<Record<string, unknown>>(query, "Failed to export org expenses");
    return rows.map(flattenEmployee);
  },

  async updateExpenseStatus(
    request: FastifyRequest,
    expenseId: string,
    status: ExpenseStatus,
    reviewerId: string,
    rejectionComment?: string,
  ): Promise<EnrichedExpense> {
    const now = new Date().toISOString();

    const updatePayload: Record<string, unknown> = { status, reviewed_at: now, reviewed_by: reviewerId };
    if (status === "REJECTED" && rejectionComment) {
      updatePayload.rejection_comment = rejectionComment;
    }

    const { data, error } = await orgTable(request, "expenses")
      .update(updatePayload)
      .eq("id", expenseId)
      .eq("status", "PENDING")
      .select(EXPENSE_ENRICHED_COLS)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to update expense status: ${error.message}`);
    }
    if (!data) {
      const current = await this.findExpenseById(request, expenseId);
      if (!current) throw new NotFoundError("Expense not found");
      throw new ExpenseAlreadyReviewed(current.status);
    }
    return flattenEmployee(data as Record<string, unknown>);
  },

  /**
   * Returns one aggregated row per employee with pending/total expense metrics.
   * Sorted: employees with ≥1 PENDING expense first, then by latest submitted_at DESC.
   *
   * Phase 30: replaced the previous 50 000-row in-memory GROUP BY with a DB-side
   * SQL aggregation via get_expense_summary_by_employee().  The function runs a
   * single indexed GROUP BY on the expenses table and joins employees once —
   * O(distinct employees) instead of O(total expenses).
   */
  async findExpenseSummaryByEmployee(
    request: FastifyRequest,
    page: number,
    limit: number,
  ): Promise<{ data: EmployeeExpenseSummary[]; total: number }> {
    const { data, error } = await supabase.rpc("get_expense_summary_by_employee", {
      p_org_id: request.organizationId,
    });

    if (error) {
      throw new Error(`Failed to fetch expense summary: ${error.message}`);
    }

    type SummaryRow = {
      employee_id: string;
      employee_name: string;
      employee_code: string | null;
      pending_count: number | string;
      pending_amount: number | string;
      total_count: number | string;
      total_amount: number | string;
      latest_expense_date: string | null;
    };

    const groups: EmployeeExpenseSummary[] = ((data ?? []) as SummaryRow[]).map((row) => ({
      employeeId: row.employee_id,
      employeeName: row.employee_name,
      employeeCode: row.employee_code,
      pendingCount: Number(row.pending_count),
      pendingAmount: Math.round(Number(row.pending_amount) * 100) / 100,
      totalCount: Number(row.total_count),
      totalAmount: Math.round(Number(row.total_amount) * 100) / 100,
      latestExpenseDate: row.latest_expense_date,
    }));

    const total = groups.length;
    const safeLimit = Math.min(100, Math.max(1, limit));
    const safeOffset = (Math.max(1, page) - 1) * safeLimit;
    return { data: groups.slice(safeOffset, safeOffset + safeLimit), total };
  },

  /**
   * feat-1: Fast paginated list of PENDING expenses from the denormalised snapshot.
   *
   * Reads from `pending_expenses` which is maintained by the snapshot worker.
   * This is an O(1) index scan on (organization_id, submitted_at DESC) instead of
   * the O(all_expenses) scan on the full expenses table.
   *
   * Falls back to `findExpensesByOrg` when a read error occurs so the API
   * remains functional even if the snapshot table is temporarily stale.
   *
   * Returns enriched rows (employee_name, employee_code) via a join so the
   * admin UI receives the same shape as the full expenses endpoint.
   */
  async findPendingFromSnapshot(
    request: FastifyRequest,
    page: number,
    limit: number,
    employeeId?: string,
  ): Promise<{ data: EnrichedExpense[]; total: number; source: "snapshot" | "fallback" }> {
    const t0 = Date.now();
    const offset = (page - 1) * limit;

    let q = supabase
      .from("pending_expenses")
      .select(
        "id, organization_id, employee_id, amount, submitted_at, employees!pending_expenses_employee_id_fkey(name, employee_code)",
        { count: "exact" },
      )
      .eq("organization_id", request.organizationId)
      .order("submitted_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (employeeId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      q = (q as any).eq("employee_id", employeeId);
    }

    const { data, error, count } = await q;

    const durationMs = Date.now() - t0;
    if (durationMs > 50) {
      // Phase 6 logging: snapshot reads must be <50 ms
      // (logged at caller level with full route context)
    }

    if (error) {
      // Snapshot unavailable — return sentinel so caller can log and fall back.
      return { data: [], total: 0, source: "fallback" };
    }

    type PendingRow = {
      id: string;
      organization_id: string;
      employee_id: string;
      amount: number;
      submitted_at: string;
      employees: { name?: string; employee_code?: string } | null;
    };

    const enriched: EnrichedExpense[] = ((data ?? []) as PendingRow[]).map((row) => ({
      id: row.id,
      organization_id: row.organization_id,
      employee_id: row.employee_id,
      amount: row.amount,
      description: "",      // not stored in snapshot — admin expense list doesn't need it
      status: "PENDING" as const,
      receipt_url: null,
      submitted_at: row.submitted_at,
      reviewed_at: null,
      reviewed_by: null,
      rejection_comment: null,
      created_at: row.submitted_at,
      updated_at: row.submitted_at,
      employee_name: row.employees?.name ?? null,
      employee_code: row.employees?.employee_code ?? null,
    }));

    return { data: enriched, total: count ?? 0, source: "snapshot" };
  },
};
