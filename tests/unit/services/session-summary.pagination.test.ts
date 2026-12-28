import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  session: {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    employee_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    organization_id: "11111111-1111-4111-8111-111111111111",
    checkin_at: "2026-12-21T08:00:00.000Z",
    checkout_at: "2026-12-21T11:00:00.000Z",
    total_distance_km: 0,
    total_duration_seconds: 0,
    gps_history_pruned: false,
  },
  distancePages: [] as number[],
  points: [] as Array<{ latitude: number; longitude: number; recorded_at: string }>,
  upsertSummary: vi.fn(async () => undefined),
  updateLatestSessionDistance: vi.fn(async () => undefined),
}));

vi.mock("../../../src/config/supabase.js", () => ({
  supabaseServiceClient: {
    from: vi.fn(() => {
      const builder: Record<string, unknown> = {};
      for (const method of ["select", "update", "eq"]) {
        builder[method] = vi.fn(() => builder);
      }
      builder.single = vi.fn(async () => ({ data: mocks.session, error: null }));
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: null, error: null }).then(resolve, reject);
      return builder;
    }),
  },
}));
vi.mock("../../../src/modules/locations/locations.repository.js", () => ({
  locationsRepository: {
    findPointsForDistancePaginated: vi.fn(async (_ctx: unknown, _id: string, page: number, limit: number) => {
      mocks.distancePages.push(page);
      return mocks.points.slice((page - 1) * limit, page * limit);
    }),
  },
}));
vi.mock("../../../src/modules/session_summary/session_summary.repository.js", () => ({
  sessionSummaryRepository: { upsertSummary: mocks.upsertSummary },
}));
vi.mock("../../../src/modules/attendance/attendance.repository.js", () => ({
  attendanceRepository: { updateLatestSessionDistance: mocks.updateLatestSessionDistance },
}));
vi.mock("../../../src/utils/metrics.js", () => ({
  metrics: { incrementRecalculations: vi.fn(), recordRecalculationTime: vi.fn() },
}));
vi.mock("../../../src/utils/cache.js", () => ({
  invalidateOrgAnalytics: vi.fn(async () => undefined),
}));

import { calculateHaversineDistance } from "../../../src/utils/distance.js";
import { sessionSummaryService } from "../../../src/modules/session_summary/session_summary.service.js";

describe("distance calculation pagination", () => {
  beforeEach(() => {
    mocks.distancePages.length = 0;
    mocks.points = Array.from({ length: 2_050 }, (_, index) => ({
      latitude: 19 + index * 0.0001,
      longitude: 73,
      recorded_at: new Date(Date.UTC(2026, 11, 21, 8, 0, index)).toISOString(),
    }));
  });

  it("counts every point and carries the distance across multiple 1,000-point chunks", async () => {
    const app = { log: { info: vi.fn(), warn: vi.fn() } } as never;

    const result = await sessionSummaryService.calculateAndSaveSystem(
      app,
      mocks.session.id,
    );

    const stepMeters = calculateHaversineDistance(
      mocks.points[0]!.latitude,
      mocks.points[0]!.longitude,
      mocks.points[1]!.latitude,
      mocks.points[1]!.longitude,
    );
    const expectedKm = Math.round((stepMeters * (mocks.points.length - 1)) / 10) / 100;

    expect(mocks.distancePages).toEqual([1, 2, 3]);
    expect(result.total_distance_km).toBe(expectedKm);
    expect(result.total_distance_km).toBeGreaterThan(20);
    expect(mocks.upsertSummary).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: mocks.session.organization_id }),
      expect.objectContaining({ total_distance_km: expectedKm }),
    );
  });
});
