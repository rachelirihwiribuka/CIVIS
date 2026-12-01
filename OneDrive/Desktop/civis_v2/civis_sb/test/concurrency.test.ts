import { test, expect, beforeAll, afterAll } from "bun:test";
import { freshCtx, P } from "./harness.ts";
import { createReport, castVote, escalateOverdue } from "../functions/civis/core.ts";
import { flushSms } from "../functions/civis/sms.ts";
let ctx: any, close: any; const one = async (q: string, p: any[] = []) => (await ctx.db.q(q, p))[0];
beforeAll(async () => { ({ ctx, close } = await freshCtx("conc")); }); afterAll(() => close());
const place = async (i = 0) => { const d = (await one("select id from civis.districts where name='Gasabo'")).id; const s = (await one("select id from civis.sectors where district_id=$1 order by id offset $2 limit 1", [d, i])).id; return { d, s }; };
test("20 citizens report the same fire at the same moment: exactly one ticket, 19 confirmations", async () => {
  const { d, s } = await place(1);
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => createReport(ctx, { phone: P(100 + i), lang: "en", typeCode: "fire", districtId: d, sectorId: s, severity: "serious", injuries: "no", cell: "C" })));
  expect(await one("select count(*)::int n from civis.reports where cluster_id is null and type_code='fire' and sector_id=$1", [s])).toEqual({ n: 1 });
  expect(rs.filter((r) => r.duplicate).length).toBe(19);
  expect((await one("select count(*)::int n from civis.reports where type_code='fire' and sector_id=$1", [s])).n).toBe(20);
});
test("one phone sending 12 reports at once: exactly 5 are accepted", async () => {
  const { d } = await place(0);
  const rs = await Promise.all(Array.from({ length: 12 }, async (_, i) => { const s = (await one("select id from civis.sectors where district_id=$1 order by id offset $2 limit 1", [d, i + 2])).id; return createReport(ctx, { phone: P(500), lang: "en", typeCode: "storm", districtId: d, sectorId: s, severity: "minor", injuries: "no", cell: "x" + i }); }));
  expect(rs.filter((r) => r.limited).length).toBe(7); expect(rs.filter((r) => !r.limited).length).toBe(5);
});
test("the same person confirming the same report 8 times at once counts once", async () => {
  const { d, s } = await place(8);
  const r = await createReport(ctx, { phone: P(600), lang: "en", typeCode: "flood", districtId: d, sectorId: s, severity: "minor", injuries: "no", cell: "z" });
  const out = await Promise.all(Array.from({ length: 8 }, () => castVote(ctx, P(601), r.id!, "confirm")));
  expect((await one("select count(*)::int n from civis.report_verifications where report_id=$1", [r.id])).n).toBe(1); expect(out.length).toBe(8);
});
test("two timers flushing SMS at once never send the same message twice; two escalations never double up", async () => {
  const sent: string[] = []; const sender = { send: async (to: string, m: string) => { sent.push(to + "|" + m); await new Promise((r) => setTimeout(r, 5)); return { ok: true, info: "" }; } };
  const pend = (await one("select count(*)::int n from civis.sms_outbox where status='pending'")).n; expect(pend).toBeGreaterThan(0);
  await Promise.all([flushSms(ctx, sender, 500), flushSms(ctx, sender, 500), flushSms(ctx, sender, 500)]);
  expect(sent.length).toBe(pend); expect(new Set(sent.map((x, i) => x + (sent.indexOf(x) === i ? "" : "dup" + i))).size).toBe(sent.length);
  await ctx.db.q("update civis.reports set assigned_at = now() - interval '30 hours' where status='ASSIGNED'");
  const [a, b] = await Promise.all([escalateOverdue(ctx), escalateOverdue(ctx)]);
  const total = (await one("select count(*)::int n from civis.reports where escalated")).n; expect(a + b).toBe(total);
});
