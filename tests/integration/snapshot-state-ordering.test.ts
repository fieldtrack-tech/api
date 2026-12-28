import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const migrationSql = () =>
  readFile(
    new URL("../../supabase/migrations/20261221000100_snapshot_state_ordering.sql", import.meta.url),
    "utf8",
  );

async function database() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE TABLE public.attendance_sessions (
      id uuid PRIMARY KEY,
      employee_id uuid NOT NULL,
      organization_id uuid NOT NULL,
      checkin_at timestamptz NOT NULL,
      checkout_at timestamptz,
      total_distance_km double precision,
      total_duration_seconds integer
    );
    CREATE TABLE public.employee_latest_sessions (
      employee_id uuid PRIMARY KEY,
      organization_id uuid NOT NULL,
      session_id uuid NOT NULL,
      latest_checkin timestamptz,
      latest_checkout timestamptz,
      total_distance_km double precision,
      total_duration_seconds integer,
      status text,
      updated_at timestamptz
    );
    CREATE TABLE public.expenses (
      id uuid PRIMARY KEY,
      organization_id uuid NOT NULL,
      employee_id uuid NOT NULL,
      amount numeric NOT NULL,
      submitted_at timestamptz NOT NULL,
      status text NOT NULL
    );
    CREATE TABLE public.pending_expenses (
      id uuid PRIMARY KEY,
      organization_id uuid NOT NULL,
      employee_id uuid NOT NULL,
      amount numeric NOT NULL,
      submitted_at timestamptz NOT NULL
    );
  `);
  await db.exec(await migrationSql());
  await db.exec(`
    CREATE TRIGGER trg_update_employee_latest_session
      AFTER INSERT OR UPDATE OF checkin_at, checkout_at, total_distance_km, total_duration_seconds
      ON public.attendance_sessions
      FOR EACH ROW EXECUTE FUNCTION public.fn_update_employee_latest_session();
  `);
  return db;
}

describe("snapshot state ordering migration", () => {
  it("keeps the latest-session projection monotonic and updates the current session", async () => {
    const db = await database();
    const employeeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const organizationId = "11111111-1111-4111-8111-111111111111";
    const oldSessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const latestSessionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    try {
      await db.query(
        `INSERT INTO public.attendance_sessions
          (id, employee_id, organization_id, checkin_at, total_distance_km)
         VALUES ($1, $3, $4, '2026-12-20T09:00:00Z', 2),
                ($2, $3, $4, '2026-12-21T09:00:00Z', 3)`,
        [oldSessionId, latestSessionId, employeeId, organizationId],
      );

      await db.query(
        "UPDATE public.attendance_sessions SET total_distance_km = 99 WHERE id = $1",
        [oldSessionId],
      );
      const afterOldUpdate = await db.query<{
        session_id: string;
        total_distance_km: number;
      }>(
        "SELECT session_id, total_distance_km FROM public.employee_latest_sessions WHERE employee_id = $1",
        [employeeId],
      );
      expect(afterOldUpdate.rows[0]).toMatchObject({
        session_id: latestSessionId,
        total_distance_km: 3,
      });

      await db.query(
        "UPDATE public.attendance_sessions SET total_distance_km = 4 WHERE id = $1",
        [latestSessionId],
      );
      const afterCurrentUpdate = await db.query<{ total_distance_km: number }>(
        "SELECT total_distance_km FROM public.employee_latest_sessions WHERE employee_id = $1",
        [employeeId],
      );
      expect(afterCurrentUpdate.rows[0]?.total_distance_km).toBe(4);
    } finally {
      await db.close();
    }
  });

  it("uses the current expense status instead of replaying stale create data", async () => {
    const db = await database();
    const expenseId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    try {
      await db.query(
        `INSERT INTO public.expenses
          (id, organization_id, employee_id, amount, submitted_at, status)
         VALUES ($1, '11111111-1111-4111-8111-111111111111',
                 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 50, now(), 'PENDING')`,
        [expenseId],
      );
      await db.query("SELECT public.refresh_pending_expense_snapshot($1)", [expenseId]);
      const pending = await db.query<{ amount: string }>(
        "SELECT amount::text AS amount FROM public.pending_expenses WHERE id = $1",
        [expenseId],
      );
      expect(pending.rows[0]?.amount).toBe("50");

      await db.query("UPDATE public.expenses SET status = 'APPROVED' WHERE id = $1", [expenseId]);
      await db.query("SELECT public.refresh_pending_expense_snapshot($1)", [expenseId]);
      // Simulate the delayed/retried EXPENSE_CREATED event arriving afterward.
      await db.query("SELECT public.refresh_pending_expense_snapshot($1)", [expenseId]);
      const resolved = await db.query("SELECT id FROM public.pending_expenses WHERE id = $1", [expenseId]);
      expect(resolved.rows).toHaveLength(0);
    } finally {
      await db.close();
    }
  });
});
