import { beforeEach, describe, expect, it, vi } from "vitest";

const clients = vi.hoisted(() => ({
  createClient: vi.fn(
    (url: string, key: string, options?: Record<string, unknown>) => ({
      from: vi.fn(),
      url,
      key,
      options,
    }),
  ),
}));
const redis = vi.hoisted(() => ({ Redis: vi.fn() }));

vi.mock("@supabase/supabase-js", () => ({
  createClient: clients.createClient,
}));
vi.mock("ioredis", () => ({ Redis: redis.Redis }));

beforeEach(() => {
  vi.resetModules();
  clients.createClient.mockClear();
});

describe("Supabase client credential separation", () => {
  it("creates a fresh stateless publishable-key client for each auth exchange", async () => {
    const { createSupabaseAuthClient } = await import("../../../src/config/supabase.js");
    const first = createSupabaseAuthClient();
    const second = createSupabaseAuthClient();

    expect(first).not.toBe(second);
    expect(clients.createClient).toHaveBeenCalledTimes(2);
    expect(clients.createClient).toHaveBeenNthCalledWith(
      1,
      "https://placeholder.supabase.co",
      "sb_publishable_test_fixture",
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );
  });

  it("creates the privileged secret-key client lazily and reuses only that client", async () => {
    const { supabaseServiceClient } = await import("../../../src/config/supabase.js");
    expect(clients.createClient).not.toHaveBeenCalled();

    const firstQuery = supabaseServiceClient.from;
    const secondQuery = supabaseServiceClient.from;

    expect(firstQuery).toBe(secondQuery);
    expect(clients.createClient).toHaveBeenCalledTimes(1);
    expect(clients.createClient).toHaveBeenCalledWith(
      "https://placeholder.supabase.co",
      "sb_secret_test_fixture",
    );
  });

  it("does not open a Redis client when workers are disabled", async () => {
    const { getCached } = await import("../../../src/utils/cache.js");

    await expect(getCached("isolated", 30, async () => "local result")).resolves.toBe("local result");
    expect(redis.Redis).not.toHaveBeenCalled();
  });
});
