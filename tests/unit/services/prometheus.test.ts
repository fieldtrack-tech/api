import Fastify from "fastify";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import prometheusPlugin, { snapshotReconciliationLastSuccessSeconds } from "../../../src/plugins/prometheus.js";
import { startReconciliationJob } from "../../../src/workers/reconciliation.job.js";

const { depth, select, eq, rpc } = vi.hoisted(() => {
  const depth = vi.fn(async () => 4);
  const eq = vi.fn(async (_column: string, status: string): Promise<{
    count: number | null; error: { message: string } | null; data: null;
  }> => ({
    count: status === "pending" ? 3201 : 7,
    error: null,
    data: null,
  }));
  const select = vi.fn(() => ({ eq }));
  return { depth, select, eq, rpc: vi.fn() };
});

vi.mock("../../../src/config/env.js", () => ({ env: { METRICS_SCRAPE_TOKEN: "test-scrape" } }));
vi.mock("../../../src/config/supabase.js", () => ({
  supabaseServiceClient: { from: () => ({ select }), rpc },
}));
vi.mock("../../../src/workers/distance.queue.js", () => ({
  distanceQueue: { getWaitingCount: depth },
  distanceFailedQueue: { count: depth },
}));
vi.mock("../../../src/workers/analytics.queue.js", () => ({
  analyticsQueue: { getWaitingCount: depth },
  analyticsFailedQueue: { count: depth },
}));

describe("Prometheus scrapes", () => {
  const headers = { authorization: "Bearer test-scrape" };
  const app = Fastify();
  app.register(prometheusPlugin);
  app.get("/failed", async () => { throw new Error("test failure"); });

  afterAll(async () => { await app.close(); });

  it("rejects an unauthorized scrape before querying Redis or Supabase", async () => {
    const response = await app.inject({ url: "/metrics" });
    expect(response.statusCode).toBe(401);
    expect(depth).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it("uses exact counts beyond a page and preserves only the failed reading", async () => {
    const first = await app.inject({ url: "/metrics", headers });
    expect(first.statusCode).toBe(200);
    expect(eq).toHaveBeenCalledWith("status", "pending");
    expect(eq).toHaveBeenCalledWith("status", "dead");
    expect(select).toHaveBeenCalledTimes(2);
    expect(select).toHaveBeenCalledWith("id", { count: "exact", head: true });
    expect(first.body).toContain("retry_intents_pending 3201\n");
    expect(first.body).toContain("retry_intents_dead 7\n");

    eq.mockImplementation(async (_column, status) => status === "pending"
      ? { count: null, error: { message: "unavailable" }, data: null }
      : { count: 0, error: null, data: null });
    const next = await app.inject({ url: "/metrics", headers });
    expect(next.statusCode).toBe(200);
    expect(next.body).toContain("retry_intents_pending 3201\n");
    expect(next.body).toContain("retry_intents_dead 0\n");
  });

  it("accounts for a failed request only once", async () => {
    const scrape = async () => (await app.inject({ url: "/metrics", headers })).body
      .match(/^http_requests_in_flight (\S+)$/m)?.[1];
    const before = await scrape();
    expect(before).toBeDefined();
    expect((await app.inject({ url: "/failed" })).statusCode).toBe(500);
    expect(await scrape()).toBe(before);
  });
});

describe("snapshot reconciliation", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("skips overlaps, records successful no-ops but not failures, and stops on close", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const app = Fastify();
    await app.ready();
    const interval = 5 * 60_000;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    rpc.mockImplementationOnce(async () => {
      await pending;
      return { data: 0, error: null };
    }).mockResolvedValueOnce({ data: null, error: { message: "failed" } });
    startReconciliationJob(app);
    await vi.advanceTimersByTimeAsync(interval);
    expect(rpc).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    const success = Date.now() / 1000;
    expect((await snapshotReconciliationLastSuccessSeconds.get()).values[0].value).toBe(success);
    await vi.advanceTimersByTimeAsync(interval);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect((await snapshotReconciliationLastSuccessSeconds.get()).values[0].value).toBe(success);
    await app.close();
    await vi.advanceTimersByTimeAsync(interval);
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});
