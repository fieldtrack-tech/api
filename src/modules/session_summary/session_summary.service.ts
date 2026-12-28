import type { FastifyRequest, FastifyInstance } from "fastify";
import type { AttendanceSession } from "../attendance/attendance.schema.js";
import { sessionSummaryRepository } from "./session_summary.repository.js";
import { locationsRepository } from "../locations/locations.repository.js";
import { attendanceRepository } from "../attendance/attendance.repository.js";
import { calculateHaversineDistance } from "../../utils/distance.js";
import { BadRequestError, NotFoundError } from "../../utils/errors.js";
import { metrics } from "../../utils/metrics.js";
import { env } from "../../config/env.js";
import { supabaseServiceClient as supabase } from "../../config/supabase.js";
import type { RecalculateResponse } from "./session_summary.schema.js";
import type { TenantContext } from "../../utils/tenant.js";
import { performance } from "perf_hooks";
import { invalidateOrgAnalytics } from "../../utils/cache.js";

// ─── Constants ─────────────────────────────────────────────────────────────────

/**
 * Number of GPS point-pairs processed synchronously before yielding the event
 * loop via setImmediate. Keeps the Haversine inner loop from starving I/O on
 * dense sessions (about ten yields per 1,000 points).
 */
const YIELD_EVERY_N_PAIRS = 100;

/** Number of location rows fetched per Supabase round-trip. */
const CHUNK_SIZE = 1000;

// ─── Shared Streaming Core ─────────────────────────────────────────────────────

/**
 * Streams all GPS points for a session in CHUNK_SIZE pages, accumulates the
 * Haversine distance, and yields the event loop every YIELD_EVERY_N_PAIRS
 * synchronous iterations so in-flight HTTP requests are never starved.
 *
 * Memory complexity: O(1) — only one chunk lives in memory at a time.
 * The last point of each chunk is carried forward to bridge chunk boundaries.
 *
 * Phase 18: Uses TenantContext interface for type-safe tenant isolation
 * without requiring a full FastifyRequest.
 *
 * @returns  { totalDistanceMeters, totalPoints }
 * @throws   BadRequestError when the session exceeds MAX_POINTS_PER_SESSION
 */
async function streamAndCalculateDistance(
  ctx: TenantContext,
  sessionId: string,
): Promise<{ totalDistanceMeters: number; totalPoints: number }> {
  // Phase 18: enforceTenant() now accepts TenantContext directly.
  // No unsafe cast required — type-safe tenant isolation.
  let totalDistanceMeters = 0;
  let totalPoints = 0;
  let page = 1;
  let hasMore = true;
  let pairsProcessedInBatch = 0;

  // Tracks the last point of the previous chunk to bridge the inter-chunk gap
  // without breaking the route line mathematically.
  let lastPointFromPreviousChunk: {
    latitude: number;
    longitude: number;
    recorded_at: string;
  } | null = null;

  while (hasMore) {
    const pointsChunk =
      await locationsRepository.findPointsForDistancePaginated(
        ctx,
        sessionId,
        page,
        CHUNK_SIZE,
      );

    if (pointsChunk.length === 0) {
      break;
    }

    totalPoints += pointsChunk.length;

    // Guard: reject pathologically large sessions before they saturate the loop.
    // Admins can raise MAX_POINTS_PER_SESSION via env var if legitimate need exists.
    if (totalPoints > env.MAX_POINTS_PER_SESSION) {
      throw new BadRequestError(
        `Session exceeds the maximum allowed GPS points ` +
        `(${env.MAX_POINTS_PER_SESSION}). ` +
        `Recalculation rejected to protect the event loop. ` +
        `Raise MAX_POINTS_PER_SESSION to override.`,
      );
    }

    // Bridge the gap between this chunk and the previous one.
    if (lastPointFromPreviousChunk !== null) {
      totalDistanceMeters += calculateHaversineDistance(
        lastPointFromPreviousChunk.latitude,
        lastPointFromPreviousChunk.longitude,
        pointsChunk[0].latitude,
        pointsChunk[0].longitude,
      );
      pairsProcessedInBatch++;
    }

    // Inner loop — accumulate distance within this chunk.
    for (let i = 0; i < pointsChunk.length - 1; i++) {
      const p1 = pointsChunk[i];
      const p2 = pointsChunk[i + 1];

      totalDistanceMeters += calculateHaversineDistance(
        p1.latitude,
        p1.longitude,
        p2.latitude,
        p2.longitude,
      );

      pairsProcessedInBatch++;

      // Yield the event loop periodically to prevent starving I/O during
      // long synchronous CPU runs on high-density sessions.
      if (pairsProcessedInBatch >= YIELD_EVERY_N_PAIRS) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        pairsProcessedInBatch = 0;
      }
    }

    // Carry the tail of this chunk forward for the next iteration.
    lastPointFromPreviousChunk = pointsChunk[pointsChunk.length - 1] ?? null;

    if (pointsChunk.length < CHUNK_SIZE) {
      // Received fewer rows than requested — we have reached the last page.
      hasMore = false;
    } else {
      page++;
    }
  }

  // Round to 2 decimal places to eliminate floating-point noise.
  totalDistanceMeters = Math.round(totalDistanceMeters * 100) / 100;

  return { totalDistanceMeters, totalPoints };
}

/**
 * Validates that a session's duration is within the configured ceiling.
 * An abnormally long session (e.g. a dev session left open for weeks) produces
 * meaningless duration_seconds and should not silently pollute analytics.
 *
 * @throws BadRequestError when duration exceeds MAX_SESSION_DURATION_HOURS
 */
function validateSessionDuration(
  checkInAt: string,
  checkOutAt: string | null,
  sessionId: string,
): number {
  const checkInMs = new Date(checkInAt).getTime();
  const endMs = checkOutAt ? new Date(checkOutAt).getTime() : Date.now();

  const durationSeconds = Math.max(0, Math.floor((endMs - checkInMs) / 1000));
  const durationHours = durationSeconds / 3600;

  if (durationHours > env.MAX_SESSION_DURATION_HOURS) {
    throw new BadRequestError(
      `Session ${sessionId} has an abnormal duration of ${durationHours.toFixed(1)} hours ` +
      `(maximum allowed: ${env.MAX_SESSION_DURATION_HOURS} hours). ` +
      `Recalculation rejected. Raise MAX_SESSION_DURATION_HOURS to override.`,
    );
  }

  return durationSeconds;
}

// ─── Service ───────────────────────────────────────────────────────────────────

type CalculationSession = Pick<AttendanceSession, "id" | "employee_id" | "organization_id" | "checkin_at" | "checkout_at">;

async function calculateSummary(
  session: CalculationSession,
  log: FastifyInstance["log"],
  startTime: number,
  source: "http" | "background_worker",
): Promise<RecalculateResponse> {
  const { id: sessionId, organization_id: organizationId } = session;
  const ctx = { organizationId };
  const durationSeconds = validateSessionDuration(session.checkin_at, session.checkout_at, sessionId);
  const { totalDistanceMeters, totalPoints } = await streamAndCalculateDistance(ctx, sessionId);
  const totalDistanceKm = Math.round(totalDistanceMeters / 10) / 100;
  const result = {
    session_id: sessionId,
    total_distance_km: totalDistanceKm,
    total_duration_seconds: durationSeconds,
  };
  await sessionSummaryRepository.upsertSummary(ctx, {
    ...result,
    avg_speed_kmh: durationSeconds > 0
      ? Math.round((totalDistanceMeters / 1000 / (durationSeconds / 3600)) * 100) / 100
      : 0,
  });

  // Retrying either write is safe: both replace absolute totals for the same session.
  const { error, count } = await supabase
    .from("attendance_sessions")
    .update({
      total_distance_km: totalDistanceKm,
      total_duration_seconds: durationSeconds,
      distance_recalculation_status: "done",
    }, { count: "exact" })
    .eq("id", sessionId)
    .eq("organization_id", organizationId);
  if (error) throw new Error(`Failed to persist attendance totals: ${error.message}`);
  if (count === 0) throw new NotFoundError("Attendance session not found");

  // Only the analytics worker recomputes daily metrics; never increment them on retries.
  void attendanceRepository.updateLatestSessionDistance(sessionId, totalDistanceKm, durationSeconds)
    .catch((err: unknown) => log.warn({ sessionId, err }, "Failed to update latest session distance snapshot"));
  void invalidateOrgAnalytics(organizationId)
    .catch((err: unknown) => log.warn({ sessionId, err }, "Failed to invalidate analytics cache after recalculation"));
  const executionTimeMs = Math.round(performance.now() - startTime);
  metrics.incrementRecalculations();
  metrics.recordRecalculationTime(executionTimeMs);
  log.info(
    { sessionId, employeeId: session.employee_id, organizationId, totalDistanceMeters,
      durationSeconds, totalPoints, executionTimeMs, source },
    "Calculated and saved session summary",
  );
  return result;
}

export const sessionSummaryService = {
  /**
   * HTTP-path recalculation: invoked by the /recalculate endpoint.
   *
   * Uses the authenticated FastifyRequest for full tenant enforcement and
   * structured request-scoped logging. Validates session ownership before
   * any computation begins.
   */
  async calculateAndSave(
    request: FastifyRequest,
    sessionId: string,
  ): Promise<RecalculateResponse> {
    const startTime = performance.now();

    // 1. Fetch the session — enforces tenant isolation via enforceTenant()
    const session = await attendanceRepository.getSessionById(
      request,
      sessionId,
    );
    if (!session) {
      throw new NotFoundError("Attendance session not found");
    }
    if (session.gps_history_pruned) {
      throw new BadRequestError("This session's GPS history has expired. Its saved summary is still available.");
    }

    return calculateSummary(session, request.log, startTime, "http");
  },

  /**
   * Worker-path recalculation: invoked by the background distance worker.
   *
   * Uses the Supabase service role client to fetch session data (bypassing
   * tenant RLS) then delegates all streaming computation to the shared
   * streamAndCalculateDistance() core. Uses FastifyInstance for structured
   * logging instead of a request-scoped logger.
   *
   * The organizationId extracted from the session is used to scope all
   * subsequent repository calls through enforceTenant(), preserving the
   * tenant isolation contract even in the background worker path.
   */
  async calculateAndSaveSystem(
    fastifyApp: FastifyInstance,
    sessionId: string,
  ): Promise<RecalculateResponse> {
    const startTime = performance.now();

    // 1. Fetch session data via service role (worker has no tenant context yet)
    const { data: sessionData, error: sessionErr } = await supabase
      .from("attendance_sessions")
      .select("id, employee_id, organization_id, checkin_at, checkout_at, total_distance_km, total_duration_seconds, gps_history_pruned")
      .eq("id", sessionId)
      .single();

    if (sessionErr && sessionErr.code !== "PGRST116") {
      throw new Error(`Worker: failed to fetch attendance session: ${sessionErr.message}`);
    }
    if (!sessionData) {
      throw new NotFoundError(
        `Worker: attendance session not found — id=${sessionId}`,
      );
    }
    if (sessionData.gps_history_pruned) {
      return {
        session_id: sessionId,
        total_distance_km: Number(sessionData.total_distance_km ?? 0),
        total_duration_seconds: Number(sessionData.total_duration_seconds ?? 0),
      };
    }

    return calculateSummary(sessionData, fastifyApp.log, startTime, "background_worker");
  },
};
