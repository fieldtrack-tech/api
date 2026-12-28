import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const migrationSql = () =>
  readFile(
    new URL("../../supabase/migrations/20261221000200_webhook_dlq_audit_idempotency.sql", import.meta.url),
    "utf8",
  );

describe("webhook DLQ audit idempotency migration", () => {
  it("keeps ordinary append-only rows nullable and supports conflict-target retries", async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE TABLE public.admin_audit_log (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          event text NOT NULL
        );
      `);
      const migration = await migrationSql();
      await db.exec(migration);
      await db.exec(migration);

      await db.query("INSERT INTO public.admin_audit_log (event) VALUES ('ordinary-1'), ('ordinary-2')");
      await db.query(
        "INSERT INTO public.admin_audit_log (event, idempotency_key) VALUES ('archived', 'webhook:key')",
      );
      await db.query(
        `INSERT INTO public.admin_audit_log (event, idempotency_key)
         VALUES ('retried', 'webhook:key')
         ON CONFLICT (idempotency_key) DO NOTHING`,
      );

      const rows = await db.query<{ event: string; idempotency_key: string | null }>(
        "SELECT event, idempotency_key FROM public.admin_audit_log ORDER BY event",
      );
      expect(rows.rows).toHaveLength(3);
      expect(rows.rows.filter((row) => row.idempotency_key === null)).toHaveLength(2);
      expect(rows.rows.find((row) => row.idempotency_key === "webhook:key")?.event).toBe("archived");
    } finally {
      await db.close();
    }
  });
});
