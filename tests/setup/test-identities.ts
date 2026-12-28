import jwt from "jsonwebtoken";

// UUIDs satisfy Zod v4's RFC-4122 version and variant requirements.
export const TEST_ORG_ID = "11111111-1111-4111-8111-111111111111";
export const TEST_ORG_ID_B = "22222222-2222-4222-8222-222222222222";
export const TEST_EMPLOYEE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const TEST_ADMIN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const TEST_SESSION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
export const TEST_JWT_SECRET = "test-jwt-secret-placeholder";

export function signTestToken(payload: Record<string, unknown>): string {
  return jwt.sign(payload, TEST_JWT_SECRET);
}
