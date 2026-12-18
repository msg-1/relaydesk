import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs against a real Postgres with pgvector >= 0.8. Creates and drops its own database.
const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? "postgres://postgres:postgres@localhost:5432/postgres";
const TEST_DB = "relaydesk_test";
const MIGRATION = fileURLToPath(new URL("../../../db/migrations/20261218000000_init.sql", import.meta.url));

const DIMS = 768;
// A vector built from (index, weight) pairs, in pgvector's text format.
const vec = (...parts: Array<[number, number]>) => {
  const v = new Array<number>(DIMS).fill(0);
  for (const [i, w] of parts) v[i] = w;
  return `[${v.join(",")}]`;
};

let db: pg.Client;
const A = { tenant: "", doc: "" };
const B = { tenant: "", doc: "" };

// Same steps core-api will run per request: non-owner role, tenant scoped to this transaction only.
async function asTenant<T>(tenantId: string | null, fn: () => Promise<T>): Promise<T> {
  await db.query("begin");
  try {
    await db.query("set local role relaydesk_app");
    if (tenantId) await db.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    return await fn();
  } finally {
    await db.query("rollback");
  }
}

async function addChunk(tenant: string, doc: string, ordinal: number, content: string, embedding: string) {
  await db.query(
    "insert into chunks (tenant_id, document_id, ordinal, content, embedding) values ($1, $2, $3, $4, $5)",
    [tenant, doc, ordinal, content, embedding],
  );
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.query(`create database ${TEST_DB}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
  await db.query(readFileSync(MIGRATION, "utf8").split("-- migrate:down")[0]!);

  // Seed as the admin (superuser), which bypasses RLS.
  for (const [t, slug] of [[A, "brewbox"], [B, "oss-docs"]] as const) {
    t.tenant = (await db.query("insert into tenants (slug, name) values ($1, $1) returning id", [slug])).rows[0].id;
    t.doc = (await db.query("insert into documents (tenant_id, title) values ($1, 'Help') returning id", [t.tenant])).rows[0].id;
  }
  await addChunk(A.tenant, A.doc, 0, "To pause your subscription, open Account and choose Skip next delivery.", vec([0, 0.6], [1, 0.8]));
  await addChunk(A.tenant, A.doc, 1, "Error code BRW-4012 means the card was declined.", vec([5, 1]));
  await addChunk(B.tenant, B.doc, 0, "The secret word zanzibar appears only in tenant B.", vec([9, 1]));
});

afterAll(async () => {
  await db?.end();
});

describe("tenant isolation (RLS)", () => {
  it("shows a tenant only its own rows", async () => {
    const counts = await asTenant(A.tenant, async () =>
      (await db.query(`select (select count(*) from tenants)::int as t,
                              (select count(*) from documents)::int as d,
                              (select count(*) from chunks)::int as c`)).rows[0],
    );
    expect(counts).toEqual({ t: 1, d: 1, c: 2 });
  });

  it("hides another tenant's content from search, even on an exact keyword", async () => {
    const rows = await asTenant(A.tenant, async () =>
      (await db.query("select * from hybrid_search($1, 'zanzibar')", [vec([9, 1])])).rows,
    );
    // The vector half always returns the tenant's nearest chunks, relevant or not, so expect A's rows only.
    expect(rows.every((r) => r.document_id === A.doc)).toBe(true);
    expect(rows.some((r) => r.content.includes("zanzibar"))).toBe(false);
  });

  it("fails closed when no tenant is set", async () => {
    await expect(asTenant(null, () => db.query("select count(*) from chunks"))).rejects.toThrow(
      /unrecognized configuration parameter|invalid input syntax for type uuid/,
    );
  });

  it("rejects writing a row for another tenant", async () => {
    await expect(
      asTenant(A.tenant, () => addChunk(B.tenant, B.doc, 999, "sneaky", vec([3, 1]))),
    ).rejects.toThrow(/row-level security policy/);
  });
});

describe("hybrid_search", () => {
  it("finds an exact code through the keyword half when the vector is unrelated", async () => {
    const rows = await asTenant(A.tenant, async () =>
      (await db.query("select content from hybrid_search($1, 'BRW-4012')", [vec([2, 1])])).rows,
    );
    expect(rows[0]?.content).toContain("BRW-4012");
  });

  it("finds a paraphrase through the vector half when no keyword matches", async () => {
    const rows = await asTenant(A.tenant, async () =>
      (await db.query("select content from hybrid_search($1, 'halt my plan')", [vec([0, 1])])).rows,
    );
    expect(rows[0]?.content).toContain("pause your subscription");
  });

});
