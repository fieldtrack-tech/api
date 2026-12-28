import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import jwt, { type SignOptions } from "jsonwebtoken";

vi.unmock("../../../src/auth/jwtVerifier.js");

const originalSupabaseUrl = process.env["SUPABASE_URL"];
const kid = "local-es256-key";

let server: Server;
let privateKey: KeyObject;
let baseUrl: string;
let verifySupabaseToken: (token: string) => Promise<Record<string, unknown>>;

function signToken(
  overrides: SignOptions = {},
  payload: Record<string, unknown> = {},
): string {
  const { keyid, ...options } = overrides;
  return jwt.sign(
    {
      sub: "11111111-1111-4111-8111-111111111111",
      role: "EMPLOYEE",
      org_id: "22222222-2222-4222-8222-222222222222",
      employee_id: "33333333-3333-4333-8333-333333333333",
      ...payload,
    },
    privateKey,
    {
      algorithm: "ES256",
      issuer: `${baseUrl}/auth/v1`,
      audience: "authenticated",
      expiresIn: "5m",
      ...(keyid === undefined ? {} : { keyid }),
      ...options,
    },
  );
}

beforeAll(async () => {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  privateKey = keys.privateKey;
  const publicJwk = keys.publicKey.export({ format: "jwk" });

  server = createServer((request, response) => {
    if (request.url === "/auth/v1/.well-known/jwks.json") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        keys: [{ ...publicJwk, kid, use: "sig", alg: "ES256" }],
      }));
      return;
    }
    response.statusCode = 404;
    response.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Local JWKS server did not bind to a TCP address");
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
  process.env["SUPABASE_URL"] = baseUrl;
  vi.resetModules();
  ({ verifySupabaseToken } = await import("../../../src/auth/jwtVerifier.js"));
});

afterAll(async () => {
  if (originalSupabaseUrl === undefined) delete process.env["SUPABASE_URL"];
  else process.env["SUPABASE_URL"] = originalSupabaseUrl;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe("verifySupabaseToken with local ES256 JWKS", () => {
  it.each([
    { audience: "authenticated" },
    { audience: ["authenticated"] },
  ])("normalizes the verified Supabase audience $audience", async ({ audience }) => {
    const payload = await verifySupabaseToken(signToken({ keyid: kid, audience }));
    expect(payload.aud).toBe("authenticated");
    expect(payload.role).toBe("EMPLOYEE");
    expect(payload.org_id).toBe("22222222-2222-4222-8222-222222222222");
  });

  it("rejects a user token without a subject", async () => {
    await expect(verifySupabaseToken(signToken({ keyid: kid }, { sub: undefined }))).rejects.toThrow(/subject/);
  });

  it.each([
    ["wrong issuer", { issuer: `${baseUrl}/wrong` }],
    ["wrong audience", { audience: "service_role" }],
    ["mixed audiences", { audience: ["authenticated", "service_role"] }],
    ["expired token", { expiresIn: -60 }],
  ])("rejects %s", async (_name, options) => {
    await expect(verifySupabaseToken(signToken({ keyid: kid, ...options }))).rejects.toThrow();
  });

  it("rejects missing and unknown key IDs", async () => {
    await expect(verifySupabaseToken(signToken())).rejects.toThrow(/kid/i);
    await expect(
      verifySupabaseToken(signToken({ keyid: "unknown-key" })),
    ).rejects.toThrow();
  });

  it("rejects incorrect algorithms, signatures, and malformed input", async () => {
    const hs256Token = jwt.sign(
      { sub: "11111111-1111-4111-8111-111111111111" },
      "wrong-algorithm-secret",
      {
        algorithm: "HS256",
        issuer: `${baseUrl}/auth/v1`,
        audience: "authenticated",
      },
    );
    const otherKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    const invalidSignature = jwt.sign(
      { sub: "11111111-1111-4111-8111-111111111111" },
      otherKey,
      {
        algorithm: "ES256",
        keyid: kid,
        issuer: `${baseUrl}/auth/v1`,
        audience: "authenticated",
      },
    );

    await expect(verifySupabaseToken(hs256Token)).rejects.toThrow(/algorithm/i);
    await expect(verifySupabaseToken(invalidSignature)).rejects.toThrow();
    await expect(verifySupabaseToken("not-a-jwt")).rejects.toThrow(/format/i);
  });
});
