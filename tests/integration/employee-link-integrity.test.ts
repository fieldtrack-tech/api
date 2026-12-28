import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EMP_A = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const migrationSql = () =>
  readFile(new URL("../../supabase/migrations/20261128000100_employee_link_integrity.sql", import.meta.url), "utf8");

async function database() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE TABLE public.users (
      id uuid PRIMARY KEY, organization_id uuid NOT NULL, role text NOT NULL
    );
    CREATE TABLE public.employees (
      id uuid PRIMARY KEY, organization_id uuid NOT NULL, user_id uuid UNIQUE REFERENCES public.users(id)
    );
  `);
  return db;
}

describe("F01 employee/account ownership migration", () => {
  it("refuses to silently bless pre-existing cross-tenant or non-employee links", async () => {
    const db = await database();
    try {
      await db.query("INSERT INTO public.users VALUES ($1, $2, 'ADMIN')", [USER_A, ORG_B]);
      await db.query("INSERT INTO public.employees VALUES ($1, $2, $3)", [EMP_A, ORG_A, USER_A]);
      await expect(db.exec(await migrationSql())).rejects.toThrow(/Invalid employee user links/);
    } finally {
      await db.close();
    }
  });

  it("enforces both link directions and preserves unlink-before-transfer", async () => {
    const db = await database();
    try {
      await db.query("INSERT INTO public.users VALUES ($1, $2, 'EMPLOYEE')", [USER_A, ORG_A]);
      await db.exec(await migrationSql());
      await db.query("INSERT INTO public.employees VALUES ($1, $2, $3)", [EMP_A, ORG_A, USER_A]);

      await expect(db.query("INSERT INTO public.employees VALUES ($1, $2, $3)", [
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc", ORG_B, USER_A,
      ])).rejects.toMatchObject({ code: "23514" });
      await expect(db.query("UPDATE public.users SET organization_id = $1 WHERE id = $2", [ORG_B, USER_A]))
        .rejects.toMatchObject({ code: "23514" });
      await expect(db.query("UPDATE public.users SET role = 'ADMIN' WHERE id = $1", [USER_A]))
        .rejects.toMatchObject({ code: "23514" });

      await db.query("UPDATE public.employees SET user_id = NULL WHERE id = $1", [EMP_A]);
      await db.query("UPDATE public.users SET organization_id = $1 WHERE id = $2", [ORG_B, USER_A]);
      const employee = (await db.query<{ user_id: string | null }>(
        "SELECT user_id FROM public.employees WHERE id = $1",
        [EMP_A],
      )).rows[0];
      expect(employee?.user_id).toBeNull();
    } finally {
      await db.close();
    }
  });
});
