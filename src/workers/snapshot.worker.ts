/**
 * snapshot.worker.ts — feat-1 snapshot table maintenance worker.
 *
 * Processes events from the "snapshot-engine" BullMQ queue and keeps the
 * four denormalised snapshot tables up to date:
 *
 *   employee_last_state      ← CHECK_IN, CHECK_OUT, LOCATION_UPDATE
 *   active_users             ← CHECK_IN, CHECK_OUT
 *   employee_metrics_snapshot← CHECK_IN, CHECK_OUT, EXPENSE_APPROVED
 *   pending_expenses         ← EXPENSE_CREATED, EXPENSE_APPROVED, EXPENSE_REJECTED
 *
 * IDEMPOTENCY STRATEGY
 * ────────────────────
 * All DB writes use UPSERT (ON CONFLICT DO UPDATE) or conditional DELETEs:
 *
 * • CHECK_IN / CHECK_OUT state fields      → UPSERT via SET (not +=)
 * • employee_metrics_snapshot totals       → full recompute from
 *                                            employee_daily_metrics + expenses
 *                                            (SET, not increment)
 * • pending_expenses insert                → ON CONFLICT DO NOTHING
 * • pending_expenses delete                → DELETE WHERE id = ?  (safe if row absent)
 * • active_users insert                    → ON CONFLICT DO UPDATE (last_seen_at)
 * • active_users delete                    → DELETE WHERE employee_id = ?
 *
 * Every job carries a deterministic jobId so BullMQ deduplicates at enqueue.
 * The worker is safe to retry any number of times.
 */

import { Worker } from "bullmq";
import { metrics } from "../utils/metrics.js";
import type { Job } from "bullmq";
import type { FastifyInstance } from "fastify";
import { redisConnectionOptions } from "../config/redis.js";
import { supabaseServiceClient as supabase } from "../config/supabase.js";
import type { SnapshotJobData } from "./snapshot.queue.js";
import { moveSnapshotToDeadLetter } from "./snapshot.queue.js";
import { fetchAllPages } from "../utils/exhaustive-pagination.js";

// ─── Guard ────────────────────────────────────────────────────────────────────

let workerStarted = false;

// ─── Slow job threshold ───────────────────────────────────────────────────────

const SLOW_JOB_MS = 200;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Recompute and UPSERT employee_metrics_snapshot from employee_daily_metrics
 * (sessions, distance, hours) and the expenses table (total approved amount).
 *
 * Full-recompute strategy: reads aggregate values and sets them — never
 * increments — so the result is deterministic regardless of retry count.
 *
 * Reads all source rows in stable pages so the REST row cap cannot silently
 * truncate lifetime aggregates. Query failures abort the job rather than
 * publishing partial totals; BullMQ retries and reconciliation can recover.
 */
async function recomputeMetricsSnapshot(
  employeeId: string,
  organizationId: string,
): Promise<void> {
  const [metrics, approvedExpenses] = await Promise.all([
    fetchAllPages(
      supabase
        .from("employee_daily_metrics")
        .select("sessions, distance_km, duration_seconds")
        .eq("employee_id", employeeId)
        .eq("organization_id", organizationId)
        .order("date", { ascending: true }),
      "snapshot-worker: failed to fetch daily metrics",
    ),
    fetchAllPages(
      supabase
        .from("expenses")
        .select("amount")
        .eq("employee_id", employeeId)
        .eq("organization_id", organizationId)
        .eq("status", "APPROVED")
        .order("id", { ascending: true }),
      "snapshot-worker: failed to fetch approved expenses",
    ),
  ]);

  const typedMetrics = metrics as Array<{
    sessions: number;
    distance_km: number;
    duration_seconds: number;
  }>;

  let totalSessions = 0;
  let totalDurationSeconds = 0;
  let totalDistanceKm = 0;
  for (const row of typedMetrics) {
    totalSessions += row.sessions ?? 0;
    totalDurationSeconds += row.duration_seconds ?? 0;
    totalDistanceKm += row.distance_km ?? 0;
  }

  const totalExpenses = (approvedExpenses as Array<{ amount: number }>).reduce(
    (sum, expense) => sum + Number(expense.amount),
    0,
  );

  const { error: upsertErr } = await supabase
    .from("employee_metrics_snapshot")
    .upsert(
      {
        employee_id:     employeeId,
        organization_id: organizationId,
        total_sessions:  totalSessions,
        total_hours:     Math.round((totalDurationSeconds / 3600) * 100) / 100,
        total_distance:  Math.round(totalDistanceKm * 10_000) / 10_000,
        total_expenses:  Math.round(totalExpenses * 100) / 100,
        last_active_at:  new Date().toISOString(),
        updated_at:      new Date().toISOString(),
      },
      { onConflict: "employee_id" },
    );

  if (upsertErr) {
    throw new Error(
      `snapshot-worker: failed to upsert employee_metrics_snapshot: ${upsertErr.message}`,
    );
  }
}

// ─── Job Handlers ─────────────────────────────────────────────────────────────

async function refreshEmployeeTracking(data: { employeeId: string; organizationId: string }): Promise<void> {
  const { error } = await supabase.rpc("refresh_employee_tracking", {
    p_org: data.organizationId, p_employee: data.employeeId,
  });
  if (error) throw new Error(`Failed to refresh employee tracking: ${error.message}`);
}

async function handleExpense(
  data: Extract<SnapshotJobData, { type: "EXPENSE_CREATED" | "EXPENSE_APPROVED" | "EXPENSE_REJECTED" }>,
): Promise<void> {
  // Refresh from the locked source row, so delayed/retried jobs cannot restore
  // a pending projection after the expense was already approved or rejected.
  const { error } = await supabase.rpc("refresh_pending_expense_snapshot", {
    p_expense_id: data.expenseId,
  });
  if (error) throw new Error(`snapshot-worker [${data.type}] refresh failed: ${error.message}`);

  if (data.type === "EXPENSE_APPROVED") {
    await recomputeMetricsSnapshot(data.employeeId, data.organizationId);
  }
}

// ─── Worker Factory ───────────────────────────────────────────────────────────

export function startSnapshotWorker(app: FastifyInstance): Worker | null {
  if (workerStarted) {
    app.log.warn("snapshot-worker already started — skipping duplicate start");
    return null;
  }

  const worker = new Worker<SnapshotJobData>(
    "snapshot-engine",
    async (job: Job<SnapshotJobData>) => {
      const t0 = Date.now();
      const { data } = job;

      switch (data.type) {
        case "CHECK_IN":
        case "CHECK_OUT":
          await refreshEmployeeTracking(data);
          await recomputeMetricsSnapshot(data.employeeId, data.organizationId);
          break;
        case "LOCATION_UPDATE":
          await refreshEmployeeTracking(data);
          break;
        case "EXPENSE_CREATED":
        case "EXPENSE_APPROVED":
        case "EXPENSE_REJECTED":
          await handleExpense(data);
          break;
        default: {
          // Exhaustive check — TypeScript will error if a new type is added
          // without a corresponding case.
          const _exhaustive: never = data;
          app.log.error(
            { type: (_exhaustive as SnapshotJobData).type },
            "snapshot-worker: unknown job type",
          );
        }
      }

      const durationMs = Date.now() - t0;
      metrics.recordWorkerJob();
      app.log.info(
        {
          jobId:   job.id,
          type:    data.type,
          durationMs,
          slow:    durationMs > SLOW_JOB_MS,
        },
        "snapshot-worker: job complete",
      );
    },
    {
      connection: redisConnectionOptions,
      concurrency: 5,
    },
  );

  worker.on("failed", async (job, err) => {
    if (!job) return;
    const isExhausted = job.finishedOn != null;
    app.log.error(
      {
        jobId:        job.id,
        type:         job.data?.type,
        attemptsMade: job.attemptsMade,
        exhausted:    isExhausted,
        error:        err.message,
      },
      "snapshot-worker: job failed",
    );

    if (isExhausted) {
      await moveSnapshotToDeadLetter(job.data, err.message).catch((dlqErr: unknown) => {
        app.log.error(
          { jobId: job.id, dlqError: String(dlqErr) },
          "snapshot-worker: failed to move job to DLQ",
        );
      });
    }
  });

  worker.on("error", (err) => {
    app.log.error({ error: err.message }, "snapshot-worker: worker-level error");
  });

  workerStarted = true;
  worker.on("closed", () => { workerStarted = false; });
  app.log.info("snapshot-worker started (queue: snapshot-engine, concurrency: 5)");
  return worker;
}
