// Each test file gets its own brand-new PostgreSQL database with the real schema + seed. Needs: postgres on localhost:5499 (see test/README).
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import type { Db, Ctx } from "../functions/civis/types.ts";
import { DEFAULT_CFG } from "../functions/civis/types.ts";

const BASE = process.env.PG_URL ?? "postgres://pgtest@localhost:5499";
const wrap = (q: any, inTx = false): Db => { const self: Db = { q: (t, p) => q.unsafe(t, p ?? []), tx: (fn) => inTx ? fn(self) : q.begin((x: any) => fn(wrap(x, true))) }; return self; };   // inside a transaction, tx() joins it (no nested BEGIN)
export async function freshCtx(name: string, salt = "test-salt-test-salt-1234"): Promise<{ ctx: Ctx; sql: any; close: () => Promise<void> }> {
  const dbname = "civis_t_" + name.replace(/\W/g, "_");
  const admin = new SQL({ url: BASE + "/postgres", max: 1 });
  await admin.unsafe(`drop database if exists ${dbname} with (force)`); await admin.unsafe(`create database ${dbname}`); await admin.close();
  const sql = new SQL({ url: `${BASE}/${dbname}`, max: 12 });
  await sql.unsafe(readFileSync(new URL("../sql/001_schema.sql", import.meta.url), "utf8"));
  await sql.unsafe(readFileSync(new URL("../sql/002_seed.sql", import.meta.url), "utf8"));
  await sql.unsafe(readFileSync(new URL("../sql/003_email.sql", import.meta.url), "utf8"));
  return { ctx: { db: wrap(sql), cfg: DEFAULT_CFG(salt) }, sql, close: () => sql.close() };
}
export const P = (n: number) => "+25078800" + String(n).padStart(4, "0");   // test phone numbers
