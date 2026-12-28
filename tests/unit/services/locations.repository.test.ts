import { beforeEach, describe, expect, it, vi } from "vitest";

type Point = { latitude: number; longitude: number; recorded_at: string };
const queryState = vi.hoisted(() => ({
  ranges: [] as Array<[number, number]>,
  rows: [] as Point[],
}));

vi.mock("../../../src/config/supabase.js", () => ({
  supabaseServiceClient: {
    from: vi.fn(() => {
      const query = {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn(async (from: number, to: number) => {
          queryState.ranges.push([from, to]);
          return { data: queryState.rows.slice(from, to + 1), error: null };
        }),
      };
      return query;
    }),
  },
}));

import { locationsRepository } from "../../../src/modules/locations/locations.repository.js";

describe("distance point repository pagination", () => {
  beforeEach(() => {
    queryState.ranges.length = 0;
    queryState.rows = Array.from({ length: 150 }, (_, index) => ({
      latitude: 19 + index / 100_000,
      longitude: 73,
      recorded_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    }));
  });

  it("honors the worker's 1,000-point internal chunk instead of the public 100-row cap", async () => {
    const rows = await locationsRepository.findPointsForDistancePaginated(
      { organizationId: "11111111-1111-4111-8111-111111111111" },
      "22222222-2222-4222-8222-222222222222",
      1,
      1000,
    );

    expect(queryState.ranges).toEqual([[0, 999]]);
    expect(rows).toHaveLength(150);
  });
});
