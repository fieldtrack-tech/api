// ─── Constants ────────────────────────────────────────────────────────────────

export const PAGINATION_DEFAULTS = {
  LIMIT: 50,
  MAX_LIMIT: 100,
} as const;

// ─── Structural type ──────────────────────────────────────────────────────────

interface Rangeable {
  range(from: number, to: number): this;
}

// ─── Helper ───────────────────────────────────────────────────────────────────

/**
 * Applies offset pagination to a Supabase query builder.
 *
 * - page is clamped to ≥ 1
 * - limit is clamped to [1, MAX_LIMIT]
 * - limit is coerced to number to handle string inputs from query params
 *
 * Usage:
 *   const { data, error } = await applyPagination(
 *     enforceTenant(request, baseQuery),
 *     page,
 *     limit,
 *   );
 */
export function applyPagination<T extends Rangeable>(
  query: T,
  page: number,
  limit: number,
  maxLimit: number = PAGINATION_DEFAULTS.MAX_LIMIT,
): T {
  const pageNumber = Math.trunc(Number(page));
  const safePage = Number.isSafeInteger(pageNumber) ? Math.max(1, pageNumber) : 1;
  const cap = Number.isSafeInteger(maxLimit) && maxLimit > 0 ? maxLimit : PAGINATION_DEFAULTS.MAX_LIMIT;
  const requested = Number(limit) || PAGINATION_DEFAULTS.LIMIT;
  const safeLimit = Math.min(cap, Math.max(1, Math.trunc(requested)));
  const offset = (safePage - 1) * safeLimit;

  return query.range(offset, offset + safeLimit - 1);
}
