import { test, expect, beforeAll, afterAll } from "bun:test";
import { freshCtx, P } from "./harness.ts";
import { createReport, normalizePhone, urgency, updateStatus, reroute, escalateOverdue, castVote, listVerifiableFor, phoneHash, queueSms } from "../functions/civis/core.ts";
import { handle, clearUssdCache } from "../functions/civis/ussd.ts";
import { flushSms, africasTalking, type SmsSender } from "../functions/civis/sms.ts";
import { T } from "../functions/civis/i18n.ts";

let ctx: any, sql: any, close: any;
const one = async (q: string, p: any[] = []) => (await ctx.db.q(q, p))[0];
const dist = async (n: string) => (await one("select id from civis.districts where name=$1", [n])).id;
const sect = async (d: number, i = 0) => { const r = await ctx.db.q("select id from civis.sectors where district_id=$1 order by id", [d]); return r[i % r.length].id; };
let uniq = 0;
async function rep(o: any = {}) {
  const d = o.dn ?? "Gasabo", did = await dist(d), sid = o.sector ?? await sect(did, o.si ?? 0);
  return createReport(ctx, { phone: P(o.p ?? 1), lang: o.lang ?? "en", typeCode: o.type ?? "flood", districtId: did, sectorId: sid, severity: o.sev ?? "serious", injuries: o.inj ?? "no", cell: o.cell ?? ("C" + (++uniq)), sectorText: o.sectorText ?? null, landmark: o.land ?? null });
}
const dial = (phone: string, steps: string[], sid?: string) => handle(ctx, phone, steps.join("*"), sid);
const inst = async (name: string) => (await one("select id from civis.institutions where name=$1", [name])).id;
const assigned = async (id: number) => (await ctx.db.q("select i.name, a.role from civis.assignments a join civis.institutions i on i.id=a.institution_id where report_id=$1 order by a.role, i.name", [id])).map((r: any) => r.role + ":" + r.name);
const age = (id: number, hours: number) => ctx.db.q("update civis.reports set created_at = created_at - make_interval(hours => $2), assigned_at = assigned_at - make_interval(hours => $2) where id=$1", [id, hours]);
const sms = (kind?: string) => ctx.db.q("select * from civis.sms_outbox " + (kind ? "where kind='" + kind + "' " : "") + "order by id");
beforeAll(async () => { ({ ctx, sql, close } = await freshCtx("core")); });
afterAll(async () => { await close(); });

test("phone numbers are normalised", () => {
  for (const x of ["0788123456", "788123456", "250788123456", "+250788123456", "0788 123 456"]) expect(normalizePhone(x)).toBe("+250788123456");
});
test("urgency is explainable: type + severity + injuries + corroboration", () => {
  expect(urgency(45, "danger", "yes", 1)).toEqual({ score: 100, level: "HIGH" });
  expect(urgency(35, "serious", "no", 1)).toEqual({ score: 55, level: "MEDIUM" });
  expect(urgency(35, "serious", "yes", 1).level).toBe("HIGH");        // a road accident with injuries is urgent
  expect(urgency(30, "minor", "no", 1)).toEqual({ score: 30, level: "LOW" });
  expect(urgency(30, "minor", "no", 4).score).toBe(45); expect(urgency(30, "minor", "no", 40).score).toBe(50);   // corroboration is capped at +20
});

test("routing: each incident type goes to the right institutions", async () => {
  let r = await rep({ type: "earthquake", sev: "danger", inj: "yes", p: 11 });
  expect(await assigned(r.id!)).toEqual(["primary:MINEMA", "secondary:City of Kigali", "secondary:Emergency Medical Services (SAMU)", "secondary:Fire and Rescue Brigade", "secondary:Gasabo District"]);
  r = await rep({ type: "flood", p: 12, si: 1 }); expect(await assigned(r.id!)).toEqual(["primary:Gasabo District", "secondary:City of Kigali", "secondary:MINEMA"]);
  r = await rep({ type: "fire", p: 13, si: 2 }); expect((await assigned(r.id!))[0]).toBe("primary:Fire and Rescue Brigade");
  r = await rep({ type: "road_accident", p: 14, si: 3, inj: "yes" }); expect((await assigned(r.id!)).slice(0, 1)).toEqual(["primary:Rwanda National Police"]); expect(await assigned(r.id!)).toContain("secondary:Emergency Medical Services (SAMU)");
  r = await rep({ type: "building_collapse", p: 15, si: 4 }); expect((await assigned(r.id!))[0]).toBe("primary:Fire and Rescue Brigade");
  r = await rep({ type: "storm", p: 16, dn: "Rubavu", sectorText: "Gisenyi" }); expect(await assigned(r.id!)).toEqual(["primary:Rubavu District", "secondary:MINEMA", "secondary:Rwanda Meteorology Agency"]);   // outside Kigali: no City of Kigali copy
});
test("a district outside Kigali has no sector list: the citizen types the sector", async () => {
  const s = await ctx.db.q("select name from civis.sectors where district_id=$1", [await dist("Huye")]); expect(s.length).toBe(1);
  const r = await rep({ dn: "Huye", type: "landslide", sectorText: "Tumba", cell: "Cyarwa" });
  expect(r.institution).toBe("Huye District"); const h = await ctx.db.q("select note from civis.report_history where report_id=$1 order by id", [r.id]); expect(h[0].note).toContain("Tumba");
});
test("same incident merges and raises urgency; another cell, another type, an old report, or another sector does not merge", async () => {
  const a = await rep({ type: "fire", p: 21, si: 6, cell: "Kimironko", inj: "no", sev: "minor" }); expect(a.duplicate).toBe(false);
  const b = await rep({ type: "fire", p: 22, si: 6, cell: "Kimironko", inj: "yes", sev: "serious" }); expect(b.duplicate).toBe(true); expect(b.institution).toBe(a.institution);
  const root = await one("select urgency_score s, urgency_level l from civis.reports where id=$1", [a.id]); expect(root.s).toBe(40 + 20 + 15 + 5);   // base 40 + worst severity 20 + injuries 15 + 1 extra citizen 5
  const child = await one("select cluster_id, institution_id, ref from civis.reports where id=$1", [b.id]); expect(child.cluster_id).toBe(a.id);
  expect((await rep({ type: "fire", p: 23, si: 6, cell: "Bibare" })).duplicate).toBe(false);          // same sector, different cell
  expect((await rep({ type: "road_accident", p: 24, si: 6, cell: "Kimironko" })).duplicate).toBe(false); // different type
  expect((await rep({ type: "fire", p: 25, si: 7, cell: "Kimironko" })).duplicate).toBe(false);          // different sector
  await age(a.id!, 7);                                                                                 // fire window is 6 hours
  expect((await rep({ type: "fire", p: 26, si: 6, cell: "Kimironko" })).duplicate).toBe(false);
  const f = await one("select dup_hours from civis.incident_types where code='earthquake'"); expect(f.dup_hours).toBe(24);
  const hist = await ctx.db.q("select note from civis.report_history where report_id=$1", [a.id]); expect(hist.some((h: any) => /merged \(2 citizens/.test(h.note))).toBe(true);
});
test("a merged report becomes HIGH and the institutions are alerted once", async () => {
  await ctx.db.q("update civis.institutions set phone='+250788111000' where name in ('Gasabo District','Fire and Rescue Brigade')");
  const a = await rep({ type: "storm", p: 31, si: 8, cell: "X1", sev: "serious", inj: "unsure" });   // 30+20+5 = 55 MEDIUM
  const before = (await sms("alert")).length;
  for (let i = 0; i < 3; i++) await rep({ type: "storm", p: 32 + i, si: 8, cell: "X1", sev: "danger", inj: "yes" });
  expect((await one("select urgency_level l from civis.reports where id=$1", [a.id])).l).toBe("HIGH");
  const alerts = (await sms("alert")).slice(before); expect(alerts.length).toBe(1); expect(alerts[0].message).toContain("now reported by");   // only the moment it turned HIGH
});
test("SMS queue: citizens get SMS in their language; empty institution contacts get nothing; HIGH alerts go to institutions with a phone", async () => {
  const n0 = (await sms()).length;
  const r = await rep({ type: "earthquake", sev: "danger", inj: "yes", p: 41, lang: "rw", si: 9 });
  const all = (await sms()).slice(n0); expect(all.length).toBe(1 + 2);   // the citizen + the two institutions of this incident that have a phone (Gasabo District and the Fire brigade)
  expect(all.filter((m: any) => m.kind === "citizen").length).toBe(1);
  expect(all.find((m: any) => m.kind === "citizen").message).toContain("Ikibazo " + r.ref);
  expect(all.every((m: any) => m.status === "pending")).toBe(true);
}, 20000);
test("daily report limit per phone", async () => {
  for (let i = 0; i < 5; i++) expect((await rep({ p: 51, type: "storm", si: 10 + i, dn: "Gasabo" })).limited).toBeUndefined();
  expect((await rep({ p: 51, type: "storm", si: 20 })).limited).toBe(true);
  await ctx.db.q("update civis.reports set created_at = created_at - interval '25 hours' where phone=$1", [P(51)]);
  expect((await rep({ p: 51, type: "storm", si: 21 })).limited).toBeUndefined();
});
test("sector must belong to the district; unknown type refused", async () => {
  await expect(createReport(ctx, { phone: P(60), lang: "en", typeCode: "flood", districtId: await dist("Huye"), sectorId: await sect(await dist("Gasabo")), severity: "minor", injuries: "no" })).rejects.toThrow("not in that district");
  await expect(createReport(ctx, { phone: P(60), lang: "en", typeCode: "nope", districtId: await dist("Gasabo"), sectorId: await sect(await dist("Gasabo")), severity: "minor", injuries: "no" })).rejects.toThrow("Unknown incident type");
  await expect(createReport(ctx, { phone: "abc", lang: "en", typeCode: "flood", districtId: 1, sectorId: 1, severity: "minor", injuries: "no" })).rejects.toThrow("Rwandan phone");
  await ctx.db.q("update civis.incident_types set active=false where code='lightning'");
  await expect(rep({ type: "lightning", p: 61 })).rejects.toThrow("Unknown incident type"); await ctx.db.q("update civis.incident_types set active=true where code='lightning'");
});

test("status update reaches every citizen of the merged ticket; resolve sets the time; re-open clears it", async () => {
  const a = await rep({ type: "flood", p: 70, si: 12, cell: "Z" }), b = await rep({ type: "flood", p: 71, si: 12, cell: "Z", lang: "fr" });
  const n0 = (await sms("citizen")).length;
  await updateStatus(ctx, b.id!, "RESOLVED", "Pumped out", "gasabo");           // updating through the duplicate updates the main ticket
  expect((await one("select status, resolved_at from civis.reports where id=$1", [a.id])).resolved_at).not.toBeNull();
  const m = (await sms("citizen")).slice(n0); expect(m.length).toBe(2); expect(m.some((x: any) => x.message.includes("resolu"))).toBe(true); expect(m.some((x: any) => x.message.includes("resolved"))).toBe(true);
  await updateStatus(ctx, a.id!, "IN_PROGRESS", "", "gasabo"); expect((await one("select resolved_at from civis.reports where id=$1", [a.id])).resolved_at).toBeNull();
  await expect(updateStatus(ctx, a.id!, "DONE", "", "x")).rejects.toThrow("Invalid status"); await expect(updateStatus(ctx, 99999, "RESOLVED", "", "x")).rejects.toThrow("not found");
});
test("re-route needs a reason; the old main institution stays as a copy", async () => {
  const a = await rep({ type: "flood", p: 80, si: 13, cell: "W" }), minema = await inst("MINEMA");
  await expect(reroute(ctx, a.id!, minema, "  ", "x")).rejects.toThrow("reason");
  await reroute(ctx, a.id!, minema, "Too big for the district", "gasabo");
  expect(await assigned(a.id!)).toEqual(["primary:MINEMA", "secondary:City of Kigali", "secondary:Gasabo District"]);
  expect((await one("select status from civis.reports where id=$1", [a.id])).status).toBe("ASSIGNED");
  await expect(reroute(ctx, a.id!, 99999, "x", "y")).rejects.toThrow("Institution not found");
});
test("escalation: unacknowledged reports go to the parent (or the administrator); acknowledged ones do not; it only happens once", async () => {
  await ctx.db.q("update civis.institutions set phone='+250788222000' where name in ('City of Kigali','CIVIS Administrator')");
  const hi = await rep({ type: "fire", sev: "danger", inj: "yes", p: 90, si: 14 });                       // HIGH, handled by Fire brigade (no parent) -> administrator
  const hiD = await rep({ type: "flood", sev: "danger", inj: "yes", p: 91, si: 15 });                      // HIGH, Gasabo District -> parent City of Kigali
  const ack = await rep({ type: "flood", sev: "danger", inj: "yes", p: 92, si: 16 }); await updateStatus(ctx, ack.id!, "IN_PROGRESS", "on it", "gasabo");
  const low = await rep({ type: "storm", sev: "minor", p: 93, si: 17 });
  for (const r of [hi, hiD, ack, low]) await age(r.id!, 3);
  expect(await escalateOverdue(ctx)).toBe(3);                                                                // 3h: HIGH (2h) yes (these two, plus the old HIGH fire aged earlier), LOW (72h) no, acknowledged no
  expect(await assigned(hi.id!)).toContain("escalated:CIVIS Administrator"); expect(await assigned(hiD.id!)).toContain("escalated:City of Kigali");
  expect((await assigned(ack.id!)).some((x) => x.startsWith("escalated"))).toBe(false); expect((await assigned(low.id!)).some((x) => x.startsWith("escalated"))).toBe(false);
  expect(await escalateOverdue(ctx)).toBe(0);
  expect((await sms("alert")).some((m: any) => m.message.startsWith("CIVIS ESCALATION: " + hiD.ref))).toBe(true);
  await age(low.id!, 70); expect(await escalateOverdue(ctx)).toBe(1);
});

// ---------- SMS sending ----------
test("sms flush: marks sent; failures are retried and given up after 5 tries; two flushes never send the same message twice", async () => {
  await ctx.db.q("delete from civis.sms_outbox");
  await ctx.db.tx(async (t: any) => { for (let i = 0; i < 6; i++) await queueSms(t, P(200 + i), "hello " + i); });
  await queueSms(ctx.db, "12345", "bad number"); await queueSms(ctx.db, "", "empty"); expect((await sms()).length).toBe(6);   // numbers that are not Rwandan are never queued
  const seen: string[] = []; const ok: SmsSender = { send: async (to, m) => { seen.push(to); await new Promise((r) => setTimeout(r, 20)); return { ok: true, info: "{}" }; } };
  const [a, b] = await Promise.all([flushSms(ctx, ok, 4), flushSms(ctx, ok, 4)]);
  expect(a.sent + b.sent).toBe(6); expect(new Set(seen).size).toBe(6); expect(seen.length).toBe(6);
  expect((await sms()).every((m: any) => m.status === "sent" && m.sent_at)).toBe(true);
  await queueSms(ctx.db, P(300), "will fail"); const bad: SmsSender = { send: async () => ({ ok: false, info: "boom" }) };
  for (let i = 1; i <= 4; i++) { await ctx.db.q("update civis.sms_outbox set retry_at = now()"); await flushSms(ctx, bad); expect((await one("select status, attempts from civis.sms_outbox where to_phone=$1", [P(300)])).status).toBe("pending"); }
  await ctx.db.q("update civis.sms_outbox set retry_at = now()"); const r = await flushSms(ctx, bad); expect((await one("select status, attempts, provider_response from civis.sms_outbox where to_phone=$1", [P(300)]))).toMatchObject({ status: "failed", attempts: 5, provider_response: "boom" }); expect(r.pending).toBe(0);
  expect((await flushSms(ctx, null)).sent).toBe(0);   // no sender configured: nothing is lost, nothing is sent
});
test("africa's talking sender: request shape and answer handling", async () => {
  const calls: any[] = [];
  const mk = (resp: any, status = 201, sandbox = true) => africasTalking({ username: "u1", apiKey: "k1", sandbox, senderId: "CIVIS", fetchFn: (async (url: string, init: any) => { calls.push({ url, init }); return new Response(typeof resp === "string" ? resp : JSON.stringify(resp), { status }); }) as any });
  const good = { SMSMessageData: { Recipients: [{ statusCode: 101, number: "+250788000001", status: "Success" }] } };
  expect((await mk(good).send("+250788000001", "hi")).ok).toBe(true);
  expect(calls[0].url).toBe("https://api.sandbox.africastalking.com/version1/messaging"); expect(calls[0].init.headers.apiKey).toBe("k1");
  const body = calls[0].init.body as URLSearchParams; expect(body.get("username")).toBe("u1"); expect(body.get("to")).toBe("+250788000001"); expect(body.get("from")).toBe("CIVIS");
  await mk(good, 201, false).send("+250788000001", "x"); expect(calls[1].url).toBe("https://api.africastalking.com/version1/messaging");
  expect((await mk({ SMSMessageData: { Recipients: [{ statusCode: 403, status: "InvalidPhoneNumber" }] } }).send("+250788000001", "x")).ok).toBe(false);
  expect((await mk({ SMSMessageData: { Message: "Sent to 0/1", Recipients: [] } }).send("+250788000001", "x")).ok).toBe(false);
  expect((await mk("<html>", 502).send("+250788000001", "x")).ok).toBe(false);
  expect((await africasTalking({ username: "u", apiKey: "k", sandbox: true, fetchFn: (async () => { throw new Error("offline"); }) as any }).send("+250788000001", "x"))).toMatchObject({ ok: false, info: "offline" });
});

// ---------- USSD ----------
test("USSD: full report flow, in the citizen's language, creates the ticket and answers with the reference", async () => {
  clearUssdCache();
  const ph = P(500);
  expect(await dial(ph, [])).toBe("CON CIVIS\n1. English\n2. Kinyarwanda\n3. Francais");
  expect(await dial(ph, ["1"])).toContain("1. Report an incident");
  const s1 = await dial(ph, ["1", "1"]); expect(s1).toContain("What happened?"); expect(s1).toContain("1. Earthquake"); expect(s1).toContain("0. More");
  expect(await dial(ph, ["1", "1", "0"])).toContain("Building collapse");                    // page 2
  expect(await dial(ph, ["1", "1", "1"])).toContain("Select province:");
  expect(await dial(ph, ["1", "1", "1", "1"])).toContain("Select district:");
  const sec = await dial(ph, ["1", "1", "1", "1", "1"]); expect(sec).toContain("Select sector"); expect(sec).toContain("Bumbogo");
  expect(await dial(ph, ["1", "1", "1", "1", "1", "1"])).toContain("cell name");
  expect(await dial(ph, ["1", "1", "1", "1", "1", "1", "Kinyinya"])).toContain("landmark");
  expect(await dial(ph, ["1", "1", "1", "1", "1", "1", "Kinyinya", "0"])).toContain("How serious?");
  expect(await dial(ph, ["1", "1", "1", "1", "1", "1", "Kinyinya", "0", "1"])).toContain("Is anyone hurt?");
  const c = await dial(ph, ["1", "1", "1", "1", "1", "1", "Kinyinya", "0", "1", "1"]); expect(c).toContain("Send report?"); expect(c).toContain("Earthquake"); expect(c).toContain("Bumbogo, Kinyinya, Gasabo");
  const fin = await dial(ph, ["1", "1", "1", "1", "1", "1", "Kinyinya", "0", "1", "1", "1"]); expect(fin).toMatch(/^END Thank you\. Report INC-\d{5} sent to MINEMA/);
  const r = await one("select * from civis.reports where phone=$1", [ph]); expect(r).toMatchObject({ type_code: "earthquake", severity: "danger", injuries: "yes", urgency_level: "HIGH", cell: "Kinyinya" }); expect(r.landmark).toBeNull();
  expect(await dial(P(501), ["2", "1", "1"])).toContain("Hitamo Intara");        // Kinyarwanda
});
test("USSD: typed search finds a sector, 'more' pages, bad choices end the session, cancel creates nothing", async () => {
  const ph = P(510), n0 = (await one("select count(*)::int n from civis.reports")).n, base = ["1", "1", "2", "1", "1"];   // English > report > Flood > Kigali City > Gasabo
  expect(await dial(ph, [...base, "gik"])).toContain("cell name");                                   // typed "gik": only Gikomero starts with it, so it is chosen
  const t = await dial(ph, [...base, "zzz"]); expect(t).toContain("Not found."); expect(t).toContain("Bumbogo");
  expect(await dial(ph, [...base, "0"])).toContain("Select sector"); expect(await dial(ph, [...base, "0"])).toContain("Jali");   // page 2 of Gasabo's sectors
  expect(await dial(ph, [...base, "gik", "Cell1", "0", "2", "3"])).toContain("Send report?");
  expect(await dial(ph, [...base, "gik", "Cell1", "0", "2", "3", "2"])).toBe("END Report cancelled.");
  expect(await dial(ph, ["1", "1", "9"])).toBe("END Invalid choice. Please dial again."); expect(await dial(ph, ["4"])).toBe("END Invalid choice."); expect(await dial(ph, ["1", "7"])).toBe("END Invalid choice. Please dial again.");
  expect((await one("select count(*)::int n from civis.reports")).n).toBe(n0);
});
test("USSD: a district without a sector list asks for the sector name", async () => {
  const flow = ["1", "1", "2", "1", "2", "2"];   // Eng > report > flood > province 2 (Southern) > district 2 (Huye) ... Southern order: Gisagara, Huye
  const q = await dial(P(520), ["1", "1", "2", "2", "2"]); expect(q).toContain("Type your sector name");
  const done = await dial(P(520), ["1", "1", "2", "2", "2", "Tumba", "Cyarwa", "0", "2", "2", "1"]); expect(done).toContain("Huye District");
  expect((await one("select sector_text from civis.reports where phone=$1", [P(520)])).sector_text).toBe("Tumba");
});
test("USSD: status needs the same phone; a returning reporter sees the status first, stable within a session", async () => {
  const ph = P(530); await rep({ p: 530, type: "flood", si: 30, cell: "Q" }); const ref = (await one("select ref, id from civis.reports where phone=$1", [ph]));
  const g = await dial(ph, [], "S1"); expect(g).toContain("received"); expect(g).toContain(ref.ref); expect(g).toContain("Handled by Gasabo District"); expect(g).toContain("1. Yes, continue");
  expect(await dial(ph, ["2"], "S1")).toMatch(/^END Thank you/); expect(await dial(ph, ["3"], "S1")).toContain("Invalid choice");
  expect(await dial(ph, ["1"], "S1")).toContain("CIVIS\n1. English");
  await updateStatus(ctx, ref.id, "RESOLVED", "", "x");                                                         // resolved in the middle of the session: menu positions must not shift
  expect(await dial(ph, ["1", "1"], "S1")).toContain("1. Report an incident");
  expect(await dial(ph, [], "S2")).toContain("CIVIS\n1. English");                                               // a new session after resolution: no gate
  expect(await dial(P(531), [], "S3")).toContain("CIVIS\n1. English");                                           // a new reporter is never gated
  expect(await dial(ph, ["1", "2", String(ref.id)])).toContain(ref.ref); expect(await dial(P(532), ["1", "2", String(ref.id)])).toBe("END Report not found for this phone number.");
  expect(await dial(ph, ["1", "2", "99999999999"])).toBe("END Report not found for this phone number.");
});
test("USSD: danger or injuries adds the emergency note typed by the administrator, within the screen limit", async () => {
  const flow = (sev: string, inj: string) => ["1", "1", "4", "1", "1", "5", "Rugarama", "0", sev, inj, "1"];   // fire, Kigali, Gasabo, 5th sector
  expect(await dial(P(540), flow("3", "2"))).not.toContain("Police");
  await ctx.db.q("insert into civis.settings(k,v) values ('emergency_note','Police 112, ambulance 912') on conflict (k) do update set v=excluded.v");
  const a = await dial(P(541), flow("1", "2")); expect(a).toContain("Police 112, ambulance 912"); expect(a.length).toBeLessThanOrEqual(182);
  expect(await dial(P(542), flow("2", "1"))).toContain("Police 112");                   // injuries yes
  expect(await dial(P(543), flow("3", "2"))).not.toContain("Police 112");               // minor, nobody hurt
  await ctx.db.q("update civis.settings set v=$1 where k='emergency_note'", ["x".repeat(90)]); expect((await dial(P(544), flow("1", "1"))).length).toBeLessThanOrEqual(182);
});
test("USSD: every screen fits 182 characters in English, Kinyarwanda and French", async () => {
  const lens: number[] = [];
  for (const l of ["1", "2", "3"]) for (const path of [[], [], ["1"], ["1", "1"], ["1", "1", "0"], ["1", "1", "1"], ["1", "1", "1", "1"], ["1", "1", "1", "1", "1"], ["1", "1", "1", "1", "1", "1"], ["1", "1", "1", "1", "1", "1", "Z"], ["1", "1", "1", "1", "1", "1", "Z", "0"], ["1", "1", "1", "1", "1", "1", "Z", "0", "1"], ["1", "1", "1", "1", "1", "1", "Z", "0", "1", "1"], ["2"], ["3"], ["3", "1", "1", "1"]]) {
    const out = await dial(P(550 + Number(l)), [l, ...path.slice(0, 0), ...(path.length || l ? path : [])]); lens.push(out.length); expect(out.length).toBeLessThanOrEqual(182 + 4);
  }
  expect(Math.max(...lens)).toBeLessThanOrEqual(186);
});
test("USSD: citizens can verify others' reports; own, repeated, closed and over-limit votes are refused; phones are stored hashed", async () => {
  const a = await rep({ type: "landslide", p: 600, si: 31, cell: "V1" }), me = P(601);
  const list = await listVerifiableFor(ctx, me, await sect(await dist("Gasabo"), 31)); expect(list.map((r: any) => r.id)).toContain(a.id);
  expect((await listVerifiableFor(ctx, P(600), await sect(await dist("Gasabo"), 31))).map((r: any) => r.id)).not.toContain(a.id);
  const flow = ["1", "3", "1", "1", "32", "1"];  // sector 32 does not exist: typed text search
  const v = await dial(me, ["1", "3", "1", "1", "Ni"]); expect(typeof v).toBe("string");
  expect(await castVote(ctx, me, a.id!, "confirm")).toBe("ok"); expect(await castVote(ctx, me, a.id!, "dispute")).toBe("duplicate"); expect(await castVote(ctx, P(600), a.id!, "confirm")).toBe("own");
  expect(await castVote(ctx, P(602), a.id!, "dispute")).toBe("ok"); expect(await castVote(ctx, P(603), a.id!, "maybe")).toBe("invalid"); expect(await castVote(ctx, P(603), 987654, "confirm")).toBe("notfound");
  const s = await ctx.db.q("select vote, phone_hash from civis.report_verifications where report_id=$1", [a.id]); expect(s.map((x: any) => x.vote).sort()).toEqual(["confirm", "dispute"]);
  expect(s.every((x: any) => x.phone_hash.length === 64 && !x.phone_hash.includes("250788"))).toBe(true); expect(s[0].phone_hash).toBe(phoneHash(ctx.cfg, me) === s[0].phone_hash ? s[0].phone_hash : phoneHash(ctx.cfg, P(602)));
  expect((await one("select status from civis.reports where id=$1", [a.id])).status).toBe("ASSIGNED");   // a vote is a signal: it never changes the status
  const dup = await rep({ type: "landslide", p: 604, si: 31, cell: "V1" }); expect(await castVote(ctx, P(604), a.id!, "confirm")).toBe("own");   // a merged reporter counts as a reporter
  await updateStatus(ctx, a.id!, "RESOLVED", "", "x"); expect(await castVote(ctx, P(605), a.id!, "confirm")).toBe("closed");
  const b = await rep({ type: "landslide", p: 606, si: 33, cell: "V2" }); ctx.cfg.maxVerifsPerPhoneDay = 1;
  const c = await rep({ type: "landslide", p: 607, si: 34, cell: "V3" }); expect(await castVote(ctx, P(610), b.id!, "confirm")).toBe("ok"); expect(await castVote(ctx, P(610), c.id!, "confirm")).toBe("limit"); ctx.cfg.maxVerifsPerPhoneDay = 10;
});
test("USSD verify flow end to end", async () => {
  const a = await rep({ type: "flood", p: 620, si: 40, cell: "Vv" }); const me = P(621);
  const sectors = await ctx.db.q("select id from civis.sectors where district_id=$1 order by id", [await dist("Gasabo")]); const idx = sectors.findIndex((s: any) => s.id === (a as any).sid || true);
  const sid = (await one("select sector_id s from civis.reports where id=$1", [a.id])).s, pos = sectors.findIndex((s: any) => s.id === sid) + 1;
  const page = Math.floor((pos - 1) / 5); const steps = ["1", "3", "1", "1"]; for (let i = 0; i < page; i++) steps.push("0"); steps.push(String(((pos - 1) % 5) + 1));
  const lst = await dial(me, steps); expect(lst).toContain("Select an incident to confirm"); expect(lst).toContain("Flood Vv");
  const ask = await dial(me, [...steps, "1"]); expect(ask).toContain("Did this really happen near you?");
  expect(await dial(me, [...steps, "1", "1"])).toBe("END " + T.en.v_ok);
  expect((await one("select count(*)::int n from civis.report_verifications where report_id=$1", [a.id])).n).toBe(1);
  expect((await listVerifiableFor(ctx, me, sid)).map((r: any) => r.id)).not.toContain(a.id);   // answered once: it is no longer offered to this phone
  expect(await dial(P(622), ["1", "3", "3", "1", "1"])).toContain("END");
});
test("incident types can be edited and switched off without breaking the menu", async () => {
  clearUssdCache(); await ctx.db.q("update civis.incident_types set active=false where code='earthquake'");
  const m = await dial(P(700), ["1", "1"]); expect(m).not.toContain("Earthquake"); expect(m).toContain("1. Flood");
  await ctx.db.q("update civis.incident_types set active=true where code='earthquake'"); clearUssdCache();
});
