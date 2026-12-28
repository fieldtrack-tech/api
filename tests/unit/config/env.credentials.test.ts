import { afterEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";

const MANAGED_KEYS = [
  "APP_ENV",
  "NODE_ENV",
  "SUPABASE_URL",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SECRET_KEY",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "REDIS_URL",
] as const;

const originalValues = new Map<string, string | undefined>(
  MANAGED_KEYS.map((key) => [key, process.env[key]]),
);

function legacyKey(role: "anon" | "service_role"): string {
  return jwt.sign({ role }, "migration-test-secret", { algorithm: "HS256" });
}

async function loadEnv(
  overrides: Partial<Record<(typeof MANAGED_KEYS)[number], string | undefined>> = {},
) {
  for (const key of MANAGED_KEYS) delete process.env[key];
  const defaults: Record<string, string> = {
    APP_ENV: "test",
    NODE_ENV: "test",
    SUPABASE_URL: "https://test.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
    SUPABASE_SECRET_KEY: "sb_secret_test",
    REDIS_URL: "redis://127.0.0.1:6379",
  };
  const values = { ...defaults, ...overrides };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
  return import("../../../src/config/env.js");
}

afterEach(() => {
  for (const key of MANAGED_KEYS) {
    const value = originalValues.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
});

describe("Supabase credential migration", () => {
  it("prefers canonical publishable and secret keys over legacy values", async () => {
    const module = await loadEnv({
      SUPABASE_ANON_KEY: "ignored-legacy-publishable",
      SUPABASE_SERVICE_ROLE_KEY: "ignored-legacy-secret",
    });

    expect(module.getEnv().SUPABASE_PUBLISHABLE_KEY).toBe("sb_publishable_test");
    expect(module.getEnv().SUPABASE_SECRET_KEY).toBe("sb_secret_test");
  });

  it("falls back independently to correctly classified legacy JWT keys", async () => {
    const anon = legacyKey("anon");
    const service = legacyKey("service_role");
    const module = await loadEnv({
      SUPABASE_PUBLISHABLE_KEY: " ",
      SUPABASE_SECRET_KEY: undefined,
      SUPABASE_ANON_KEY: anon,
      SUPABASE_SERVICE_ROLE_KEY: service,
    });

    expect(module.getEnv().SUPABASE_PUBLISHABLE_KEY).toBe(anon);
    expect(module.getEnv().SUPABASE_SECRET_KEY).toBe(service);
  });

  it("requires a role-bearing JWT when using a legacy variable", async () => {
    const module = await loadEnv({
      SUPABASE_SECRET_KEY: undefined,
      SUPABASE_SERVICE_ROLE_KEY: "sb_secret_misconfigured",
    });
    expect(() => module.getEnv()).toThrow("SUPABASE_SECRET_KEY");
  });

  it("rejects a swapped canonical privilege instead of falling back", async () => {
    await expect(
      loadEnv({
        SUPABASE_PUBLISHABLE_KEY: "sb_secret_swapped",
        SUPABASE_ANON_KEY: legacyKey("anon"),
      }).then(({ getEnv }) => getEnv()),
    ).rejects.toThrow("SUPABASE_PUBLISHABLE_KEY");
  });

  it("rejects malformed or wrong-role legacy fallback keys", async () => {
    await expect(
      loadEnv({
        SUPABASE_PUBLISHABLE_KEY: undefined,
        SUPABASE_ANON_KEY: legacyKey("service_role"),
      }).then(({ getEnv }) => getEnv()),
    ).rejects.toThrow("SUPABASE_PUBLISHABLE_KEY");

    await expect(
      loadEnv({
        SUPABASE_SECRET_KEY: undefined,
        SUPABASE_SERVICE_ROLE_KEY: "not-a-jwt",
      }).then(({ getEnv }) => getEnv()),
    ).rejects.toThrow("SUPABASE_SECRET_KEY");
  });

  it("keeps resolved credentials out of public configuration", async () => {
    const module = await loadEnv();
    expect(module.getPublicEnv()).not.toHaveProperty("SUPABASE_PUBLISHABLE_KEY");
    expect(module.getPublicEnv()).not.toHaveProperty("SUPABASE_SECRET_KEY");
    expect(module.getPrivateEnv()).toEqual(
      expect.objectContaining({ SUPABASE_SECRET_KEY: "sb_secret_test" }),
    );
  });
});
