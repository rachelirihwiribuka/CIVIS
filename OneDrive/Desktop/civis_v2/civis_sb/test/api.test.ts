import { test, expect, beforeAll, afterAll } from "bun:test";
import { freshCtx, P } from "./harness.ts";
import { makeHandler } from "../functions/civis/handler.ts";
import { createReport, updateStatus } from "../functions/civis/core.ts";
import type { SmsSender } from "../functions/civis/sms.ts";

const ENV = { ussdSecret: "ussd-secret-xyz", setupSecret: "setup-secret-xyz", cronSecret: "cron-secret-xyz", allowedOrigin: "https://civis.example.app" };
let ctx: any, close: any, H: (r: Request) => Promise<Response>; const sentSms: string[][] = []; const pending: Promise<any>[] = [];
const sender: SmsSender = { send: async (to, m) => { sentSms.push([to, m]); return { ok: true, info: "{}" }; } };
const B = "http://x/functions/v1/civis";
async function call(op: string, body: any = {}, tok = "", ip = "1.1.1.1", extra: Record<string, string> = {}) {
  const r = await H(new Request(`${B}/api/${op}`, { method: "POST", body: JSON.stringify(body), headers: { authorization: tok ? "Bearer " + tok : "", "x-forwarded-for": ip, ...extra } }));
  return { status: r.status, ...(await r.json()) } as any;
}
const PW = "Strong-pass-2026";
const one = async (q: string, p: any[] = []) => (await ctx.db.q(q, p))[0];
let admin = "", officer = "", other = "", gasaboId = 0;
beforeAll(async () => {
  ({ ctx, close } = await freshCtx("api"));
  H = makeHandler({ ctx, sender, env: ENV, waitUntil: (p) => pending.push(p) });
});
afterAll(async () => { await Promise.all(pending); await close(); });
const login = async (u: string, p = PW) => (await call("login", { username: u, password: p })).data?.token as string;

test("first administrator: needs the setup secret, a strong password, and works only once", async () => {
  expect((await call("setup", { secret: "wrong", username: "boss", password: PW })).status).toBe(404);
  expect((await call("setup", { secret: ENV.setupSecret, username: "boss", password: "short" })).error).toContain("at least 10");
  expect((await call("setup", { secret: ENV.setupSecret, username: "boss", password: "password12345" })).error).toContain("too easy");
  expect((await call("setup", { secret: ENV.setupSecret, username: "Bo", password: PW })).error).toContain("Username");
  expect((await call("setup", { secret: ENV.setupSecret, username: "boss", password: PW })).ok).toBe(true);
  expect((await call("setup", { secret: ENV.setupSecret, username: "boss2", password: PW })).error).toBe("Setup is already done");
  const lg = await call("login", { username: "boss", password: PW }); expect(lg.ok).toBe(true); expect(lg.data).toMatchObject({ role: "super_admin", must_change: true }); admin = lg.data.token;
  expect(await one("select count(*)::int n from civis.users")).toEqual({ n: 1 });
  expect((await one("select pw_hash from civis.users")).pw_hash).toMatch(/^pbkdf2\$\d+\$[0-9a-f]{32}\$[0-9a-f]{64}$/);   // never stored in clear
});
test("a new password must be changed first; then everything opens; other devices are signed out", async () => {
  expect((await call("reports", {}, admin)).status).toBe(403); expect((await call("reports", {}, admin)).must_change).toBe(true);
  const me = await call("me", {}, admin); expect(me.data.must_change).toBe(true);
  const second = await login("boss"); expect(second).toBeTruthy();
  expect((await call("password", { old_password: "wrong-wrong-1", new_password: "Another-pass-2026" }, admin)).error).toContain("Current password is wrong");
  expect((await call("password", { old_password: PW, new_password: PW }, admin)).error).toContain("different");
  expect((await call("password", { old_password: PW, new_password: "Another-pass-2026" }, admin)).ok).toBe(true);
  expect((await call("me", {}, second)).status).toBe(401);          // the other session was cut
  expect((await call("login", { username: "boss", password: PW })).status).toBe(401);
  admin = (await call("login", { username: "boss", password: "Another-pass-2026" })).data.token; expect((await call("reports", {}, admin)).ok).toBe(true);
});
test("sign-in lockout: 5 wrong tries on a name lock it (even for the right password); wrong tries from one address are limited too", async () => {
  for (let i = 0; i < 5; i++) expect((await call("login", { username: "boss", password: "nope-nope-" + i }, "", "9.9.9.1")).status).toBe(401);
  const locked = await call("login", { username: "boss", password: "Another-pass-2026" }, "", "9.9.9.2"); expect(locked.status).toBe(429);
  await ctx.db.q("delete from civis.login_attempts");
  for (let i = 0; i < 30; i++) await call("login", { username: "user" + i, password: "x" }, "", "8.8.8.8");
  expect((await call("login", { username: "boss", password: "Another-pass-2026" }, "", "8.8.8.8")).status).toBe(429);   // that address is blocked, other addresses are not
  expect((await call("login", { username: "boss", password: "Another-pass-2026" }, "", "7.7.7.7")).ok).toBe(true);
  await ctx.db.q("delete from civis.login_attempts");
  expect((await call("login", { username: "ghost", password: "whatever-1234" })).error).toBe("Wrong username or password");   // same message whether or not the name exists
});
test("sessions expire, can be signed out, and a switched-off login is cut at once", async () => {
  const t = await login("boss", "Another-pass-2026"); expect((await call("me", {}, t)).ok).toBe(true);
  await ctx.db.q("update civis.sessions set expires_at = now() - interval '1 minute' where token_hash=$1", [require("node:crypto").createHash("sha256").update(t).digest("hex")]);
  expect((await call("me", {}, t)).status).toBe(401);
  const t2 = await login("boss", "Another-pass-2026"); expect((await call("logout", {}, t2)).ok).toBe(true); expect((await call("me", {}, t2)).status).toBe(401);
  expect((await call("me", {}, "x".repeat(64))).status).toBe(401); expect((await call("me", {})).status).toBe(401);
});

test("administrator creates institutions and logins; validation; IDs and names are unique", async () => {
  const gas = (await call("adminInstitutions", {}, admin)).data.find((i: any) => i.name === "Gasabo District"); gasaboId = gas.id;
  expect(gas.code).toMatch(/^INS-\d{3}$/); expect(gas.users).toEqual([]); expect(gas.never_signed_in).toBe(true);
  const mk = (o: any) => call("newInstitution", { name: "Red Cross Rwanda", type: "national", phone: "0788123456", email: "rc@example.rw", username: "redcross", password: "Red-cross-2026!", ...o }, admin);
  expect((await mk({ name: "RC" })).error).toContain("too short"); expect((await mk({ type: "galaxy" })).error).toContain("Unknown institution type"); expect((await mk({ phone: "123" })).error).toContain("Rwandan number");
  expect((await mk({ email: "bad" })).error).toContain("Email"); expect((await mk({ username: "A" })).error).toContain("Username"); expect((await mk({ password: "short" })).error).toContain("at least 10"); expect((await mk({ name: "gasabo district" })).error).toContain("already exists");
  expect((await mk({ parent_id: 9999 })).error).toContain("Parent"); expect((await mk({ code: "x!" })).error).toContain("Institution ID"); expect((await mk({ code: gas.code })).error).toContain("already used");
  expect(await one("select count(*)::int n from civis.institutions where name='Red Cross Rwanda'")).toEqual({ n: 0 });   // a failed attempt leaves nothing behind
  const ok = await mk({ code: "RCR-01" }); expect(ok.ok).toBe(true); expect(ok.data.code).toBe("RCR-01");
  expect((await mk({ name: "Another", username: "redcross" })).error).toContain("already taken");
  expect(await one("select count(*)::int n from civis.institutions where name='Another'")).toEqual({ n: 0 });          // user failed after the institution step: all rolled back
  const auto = await mk({ name: "Plan Rwanda", username: "plan" }); expect(auto.data.code).toMatch(/^INS-\d{3}$/);
  const c = await call("login", { username: "RCR-01", password: "Red-cross-2026!" }); expect(c.ok).toBe(true); expect(c.data.must_change).toBe(true);   // sign in with the institution ID too
});
test("an officer sees and touches only the reports of their institution; admin-only calls are refused", async () => {
  await call("newUser", { institution_id: gasaboId, username: "gasabo", password: "Gasabo-pass-2026" }, admin);
  await call("newInstitution", { name: "Rubavu Helpers", type: "district", username: "rubavu", password: "Rubavu-pass-2026" }, admin);
  for (const [u, p] of [["gasabo", "Gasabo-pass-2026"], ["rubavu", "Rubavu-pass-2026"]]) { const t = (await call("login", { username: u, password: p })).data.token; await call("password", { old_password: p, new_password: PW }, t); }
  officer = await login("gasabo"); other = await login("rubavu");
  const d = (await one("select id from civis.districts where name='Gasabo'")).id, s = (await one("select id from civis.sectors where district_id=$1 order by id limit 1", [d])).id;
  const r1 = await createReport(ctx, { phone: P(1), lang: "en", typeCode: "flood", districtId: d, sectorId: s, severity: "danger", injuries: "yes", cell: "A" });
  const r2 = await createReport(ctx, { phone: P(2), lang: "en", typeCode: "road_accident", districtId: d, sectorId: s, severity: "serious", injuries: "no", cell: "B" });   // Police, SAMU, RTDA: not Gasabo
  const mine = (await call("reports", {}, officer)).data; expect(mine.map((r: any) => r.id)).toContain(r1.id); expect(mine.map((r: any) => r.id)).not.toContain(r2.id);
  expect((await call("reports", {}, other)).data).toEqual([]); expect((await call("reports", {}, admin)).data.length).toBe(2);
  expect(mine.find((r: any) => r.id === r1.id)).toMatchObject({ my_role: "primary", type: "Flood", urgency_level: "HIGH", citizens: 1, district: "Gasabo" });
  expect((await call("reportGet", { id: r2.id }, officer)).status).toBe(403); expect((await call("setStatus", { id: r2.id, status: "RESOLVED" }, officer)).status).toBe(403); expect((await call("reroute", { id: r2.id, institution_id: gasaboId, reason: "x" }, officer)).status).toBe(403);
  const det = await call("reportGet", { id: r1.id }, officer); expect(det.data.reporter).toBe("+25078***001"); expect(JSON.stringify(det.data)).not.toContain(P(1));   // the reporter's number is masked
  expect(det.data.history.length).toBeGreaterThanOrEqual(2);
  for (const op of ["sms", "adminInstitutions", "newInstitution", "editInstitution", "renameUser", "newUser", "resetPassword", "setUserDisabled", "removeUser", "rules", "addRule", "deleteRule", "saveType", "getSettings", "saveSettings", "runEscalation"]) expect((await call(op, {}, officer)).status).toBe(403);
  expect((await call("setStatus", { id: r1.id, status: "IN_PROGRESS", note: "on site" }, officer)).ok).toBe(true); expect((await call("setStatus", { id: r1.id, status: "BOGUS" }, officer)).error).toBe("Invalid status");
  expect((await call("reroute", { id: r1.id, institution_id: gasaboId, reason: "" }, officer)).error).toContain("reason");
  expect((await call("reportGet", { id: "abc" }, officer)).error).toContain("not valid");
  const st = (await call("stats", {}, officer)).data; expect(st.by_status.length).toBeGreaterThan(0); expect(st.performance[0].institution).toBe("Gasabo District");
  expect((await call("stats", {}, admin)).data.performance.length).toBeGreaterThan(0);
  expect((await call("me", {}, officer)).data.counts.open).toBe(1);
});
test("filters, CSV export and spreadsheet-formula protection", async () => {
  const d = (await one("select id from civis.districts where name='Gasabo'")).id, s = (await one("select id from civis.sectors where district_id=$1 order by id limit 1", [d])).id;
  await createReport(ctx, { phone: P(3), lang: "en", typeCode: "storm", districtId: d, sectorId: s, severity: "minor", injuries: "no", cell: "=HYPERLINK(\"http://evil\")", landmark: "@x" });
  expect((await call("reports", { level: "LOW" }, admin)).data.length).toBe(1); expect((await call("reports", { level: "SUPER" }, admin)).error).toContain("Unknown level"); expect((await call("reports", { type: "flood" }, admin)).data.length).toBe(1);
  const csv = await (await H(new Request(`${B}/api/reportsCsv`, { headers: { authorization: "Bearer " + admin } }))).text();
  const lines = csv.split("\n"); expect(lines[0]).toContain("ref,type,urgency"); expect(lines.length).toBe(4);
  expect(csv).toContain("'=HYPERLINK"); expect(csv).not.toMatch(/,=HYPERLINK/); expect(csv).not.toContain(P(3));
  expect((await H(new Request(`${B}/api/reportsCsv`))).status).toBe(401);
});
test("institution edit: escalation loops, renaming the administrator, codes", async () => {
  const list = (await call("adminInstitutions", {}, admin)).data, by = (n: string) => list.find((i: any) => i.name === n);
  const city = by("City of Kigali"), gas = by("Gasabo District"), adm = by("CIVIS Administrator");
  const ed = (i: any, o: any = {}) => call("editInstitution", { id: i.id, name: i.name, type: i.type, phone: i.phone, email: i.email, parent_id: i.parent_id, code: i.code, ...o }, admin);
  expect((await ed(city, { parent_id: gas.id })).error).toContain("loop"); expect((await ed(city, { parent_id: city.id })).error).toContain("itself"); expect((await ed(gas, { parent_id: 9999 })).error).toContain("Parent");
  expect((await ed(adm, { name: "Boss Office" })).error).toContain("cannot be renamed"); expect((await ed(adm, { active: false })).error).toContain("cannot be switched off");
  expect((await ed(gas, { code: by("MINEMA").code })).error).toContain("already used"); expect((await ed(gas, { name: "MINEMA" })).error).toContain("already has this name"); expect((await ed(gas, { phone: "07" })).error).toContain("Rwandan");
  expect((await ed(gas, { phone: "0788 555 111", email: "gasabo@example.rw" })).ok).toBe(true); expect((await one("select phone from civis.institutions where id=$1", [gas.id])).phone).toBe("+250788555111");
  expect((await call("myContact", { phone: "0788000999", email: "g@x.rw" }, officer)).ok).toBe(true);
});
test("users: rename, reset password (cuts their sessions), switch off (cuts sessions, last administrator protected)", async () => {
  const us = (await call("adminInstitutions", {}, admin)).data.flatMap((i: any) => i.users); const g = us.find((u: any) => u.username === "gasabo"), boss = us.find((u: any) => u.username === "boss");
  expect((await call("renameUser", { id: g.id, username: "boss" }, admin)).error).toContain("already taken"); expect((await call("renameUser", { id: g.id, username: "A!" }, admin)).error).toContain("Username");
  expect((await call("renameUser", { id: g.id, username: "gasabo.ops" }, admin)).ok).toBe(true); expect((await call("login", { username: "gasabo", password: PW })).status).toBe(401);
  expect((await call("resetPassword", { id: g.id, password: "short" }, admin)).error).toContain("at least 10"); expect((await call("resetPassword", { id: 99999, password: "Reset-pass-2026" }, admin)).error).toContain("not found");
  expect((await call("resetPassword", { id: g.id, password: "Reset-pass-2026" }, admin)).ok).toBe(true); expect((await call("me", {}, officer)).status).toBe(401);
  officer = (await call("login", { username: "gasabo.ops", password: "Reset-pass-2026" })).data.token; expect((await call("reports", {}, officer)).must_change).toBe(true);
  expect((await call("password", { old_password: "Reset-pass-2026", new_password: PW }, officer)).ok).toBe(true); officer = await login("gasabo.ops");
  expect((await call("setUserDisabled", { id: g.id, disabled: true }, admin)).ok).toBe(true); expect((await call("me", {}, officer)).status).toBe(401); expect((await call("login", { username: "gasabo.ops", password: PW })).status).toBe(401);
  expect((await call("setUserDisabled", { id: g.id, disabled: false }, admin)).ok).toBe(true); officer = await login("gasabo.ops");
  expect((await call("setUserDisabled", { id: boss.id, disabled: true }, admin)).error).toContain("your own login");
});
test("users: a login can be removed for good (sessions cut, not yourself, unknown user)", async () => {
  const inst = (await call("adminInstitutions", {}, admin)).data, gid = inst.find((i: any) => i.users.some((u: any) => u.username === "gasabo.ops")).id, boss = inst.flatMap((i: any) => i.users).find((u: any) => u.username === "boss");
  expect((await call("newUser", { institution_id: gid, username: "temp.user", password: "Temp-user-pass-2026" }, admin)).ok).toBe(true);
  const tok = (await call("login", { username: "temp.user", password: "Temp-user-pass-2026" })).data.token; expect(tok).toBeTruthy();
  const tu = (await call("adminInstitutions", {}, admin)).data.flatMap((i: any) => i.users).find((u: any) => u.username === "temp.user");
  expect((await call("removeUser", { id: tu.id }, admin)).ok).toBe(true);
  expect((await call("me", {}, tok)).status).toBe(401); expect((await call("login", { username: "temp.user", password: "Temp-user-pass-2026" })).status).toBe(401);
  expect((await call("adminInstitutions", {}, admin)).data.flatMap((i: any) => i.users).some((u: any) => u.username === "temp.user")).toBe(false);
  expect((await call("removeUser", { id: tu.id }, admin)).error).toContain("not found"); expect((await call("removeUser", { id: boss.id }, admin)).error).toContain("your own login");
  expect((await call("removeUser", {}, admin)).error).toContain("not valid");
});
test("routing rules: validation, a new main institution takes over, open reports can be handed over", async () => {
  const insts = (await call("adminInstitutions", {}, admin)).data, rc = insts.find((i: any) => i.name === "Red Cross Rwanda");
  const gd = (await one("select id from civis.districts where name='Gasabo'")).id;
  expect((await call("addRule", { type_code: "nope", institution_id: rc.id }, admin)).error).toContain("Unknown incident type"); expect((await call("addRule", { type_code: "flood", institution_id: 99999 }, admin)).error).toContain("Institution not found");
  expect((await call("addRule", { type_code: "flood", district_id: 99999, institution_id: rc.id }, admin)).error).toContain("District not found"); expect((await call("addRule", { type_code: "flood", institution_id: rc.id, role: "boss" }, admin)).error).toContain("primary or secondary");
  const open = (await call("reports", { type: "flood" }, admin)).data[0];
  const r = await call("addRule", { type_code: "flood", district_id: gd, institution_id: rc.id, role: "primary" }, admin); expect(r.ok).toBe(true); expect(r.data.moved).toBe(0);
  const rules = (await call("rules", {}, admin)).data.filter((x: any) => x.type_code === "flood" && x.district === "Gasabo"); expect(rules.filter((x: any) => x.role === "primary").map((x: any) => x.institution)).toEqual(["Red Cross Rwanda"]); expect(rules.some((x: any) => x.institution === "Gasabo District" && x.role === "secondary")).toBe(true);
  const d = gd, s = (await one("select id from civis.sectors where district_id=$1 order by id offset 3 limit 1", [d])).id;
  const fresh = await createReport(ctx, { phone: P(9), lang: "en", typeCode: "flood", districtId: d, sectorId: s, severity: "minor", injuries: "no", cell: "N" }); expect(fresh.institution).toBe("Red Cross Rwanda");
  const moved = await call("addRule", { type_code: "flood", district_id: gd, institution_id: gasaboId, role: "primary", move_open: true }, admin); expect(moved.data.moved).toBe(1);   // the report that Red Cross held moves back; the one Gasabo already held stays
  expect((await one("select institution_id from civis.reports where id=$1", [fresh.id])).institution_id).toBe(gasaboId);
  const rid = (await call("rules", {}, admin)).data.find((x: any) => x.type_code === "flood" && x.district === "Gasabo" && x.institution === "Red Cross Rwanda").id;
  expect((await call("deleteRule", { id: rid }, admin)).ok).toBe(true); expect((await call("deleteRule", { id: rid }, admin)).error).toContain("not found");
});
test("incident types and settings are managed by the administrator", async () => {
  const bad = (o: any) => call("saveType", { code: "drought", label_en: "Drought", label_rw: "Amapfa", label_fr: "Secheresse", base_score: 25, dup_hours: 48, ...o }, admin);
  expect((await bad({ code: "D" })).error).toContain("Code"); expect((await bad({ label_rw: "" })).error).toContain("Kinyarwanda"); expect((await bad({ base_score: 150 })).error).toContain("0 to 100"); expect((await bad({ dup_hours: 0 })).error).toContain("1 to 168");
  expect((await bad({})).ok).toBe(true); expect((await call("types", {}, officer)).data.some((t: any) => t.code === "drought")).toBe(true);
  expect((await bad({ label_en: "Drought (long)", active: false })).ok).toBe(true); expect((await one("select label_en, active from civis.incident_types where code='drought'"))).toEqual({ label_en: "Drought (long)", active: false });
  expect((await call("saveSettings", { emergency_note: "Police 112" }, admin)).ok).toBe(true); expect((await call("getSettings", {}, admin)).data.emergency_note).toBe("Police 112");
  expect((await call("districts", {}, officer)).data.length).toBe(30); expect((await call("institutions", {}, officer)).data.find((i: any) => i.name === "CIVIS Administrator")).toBeUndefined();
});
test("SMS outbox view shows masked numbers, and the timer sends the pending SMS and escalates", async () => {
  const v = (await call("sms", {}, admin)).data; expect(v.length).toBeGreaterThan(0); expect(JSON.stringify(v)).not.toMatch(/\+250788\d{6}/); expect(v[0].to_phone).toMatch(/\*\*\*/);
  expect((await H(new Request(`${B}/cron/tick`, { method: "POST" }))).status).toBe(404); expect((await H(new Request(`${B}/cron/tick`, { method: "POST", headers: { "x-cron-secret": "wrong" } }))).status).toBe(404);
  await Promise.all(pending); { const dd = (await one("select id from civis.districts where name='Nyarugenge'")).id, ss = (await one("select id from civis.sectors where district_id=$1 order by id limit 1", [dd])).id; await createReport(ctx, { phone: P(77), lang: "en", typeCode: "building_collapse", districtId: dd, sectorId: ss, severity: "danger", injuries: "yes", cell: "E" }); }
  const before = sentSms.length, r = await H(new Request(`${B}/cron/tick`, { method: "POST", headers: { "x-cron-secret": ENV.cronSecret } })); const j: any = await r.json(); expect(j.ok).toBe(true);
  expect(sentSms.length).toBeGreaterThan(before); expect(await one("select count(*)::int n from civis.sms_outbox where status='pending' and attempts<5")).toEqual({ n: j.sms.pending });
  
  await ctx.db.q("update civis.reports set assigned_at = now() - interval '5 hours' where urgency_level='HIGH' and status='ASSIGNED'"); const j2: any = await (await H(new Request(`${B}/cron/tick`, { method: "POST", headers: { "x-cron-secret": ENV.cronSecret } }))).json(); expect(j2.escalated).toBeGreaterThanOrEqual(1);
});
test("Africa's Talking USSD address: needs the secret; answers in plain text; survives bad input; the SMS go out afterwards", async () => {
  const ussd = (secret: string, form: Record<string, string>) => H(new Request(`${B}/ussd/${secret}`, { method: "POST", body: new URLSearchParams(form).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } }));
  expect((await ussd("wrong", { phoneNumber: P(900), text: "" })).status).toBe(404); expect((await H(new Request(`${B}/ussd/`, { method: "POST", body: "" }))).status).toBe(404);
  const r = await ussd(ENV.ussdSecret, { sessionId: "ATUid_1", serviceCode: "*384*1#", phoneNumber: "+250788000900", text: "", networkCode: "63510" });
  expect(r.status).toBe(200); expect(r.headers.get("content-type")).toContain("text/plain"); expect(await r.text()).toBe("CON CIVIS\n1. English\n2. Kinyarwanda\n3. Francais");
  expect(await (await ussd(ENV.ussdSecret, { sessionId: "ATUid_1", phoneNumber: "+250788000900", text: "1*1" })).text()).toContain("What happened?");
  expect(await (await ussd(ENV.ussdSecret, { sessionId: "s", phoneNumber: "", text: "1*1" })).text()).toMatch(/^(CON|END) /);   // no phone number: still an answer, never a crash
  expect(await (await ussd(ENV.ussdSecret, { sessionId: "s", phoneNumber: "+250788000900", text: "1*1*1*1*1*1*" + "x".repeat(5000) })).text()).toMatch(/^(CON|END) /);
  expect(await (await ussd(ENV.ussdSecret, { sessionId: "s", phoneNumber: "+250788000900", text: "***" })).text()).toMatch(/^(CON|END) /);
  const n0 = sentSms.length, fin = await (await ussd(ENV.ussdSecret, { sessionId: "ATUid_2", phoneNumber: "+250788000901", text: "1*1*2*1*1*1*Remera*0*2*2*1" })).text(); expect(fin).toMatch(/^END Thank you\. Report INC-\d{5} sent to Rwanda Meteorology|Gasabo|Red Cross/);
  await Promise.all(pending); expect(sentSms.length).toBeGreaterThan(n0); expect(sentSms.some(([to]) => to === "+250788000901")).toBe(true);
});
test("web safety: unknown calls, prototype names, bad JSON, big bodies, CORS", async () => {
  for (const op of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect((await call(op, {}, admin)).status).toBe(404);
  expect((await call("nonsense", {}, admin)).error).toBe("Unknown action");
  const bad = await H(new Request(`${B}/api/me`, { method: "POST", body: "{not json", headers: { authorization: "Bearer " + admin } })); expect(bad.status).toBe(400);
  expect((await H(new Request(`${B}/api/me`, { method: "POST", body: "x".repeat(30000), headers: { authorization: "Bearer " + admin } }))).status).toBe(413);
  expect((await H(new Request(`${B}/api/me`, { method: "DELETE" }))).status).toBe(404);
  const ok = await H(new Request(`${B}/api/me`, { method: "OPTIONS", headers: { origin: "https://civis.example.app" } })); expect(ok.status).toBe(204); expect(ok.headers.get("access-control-allow-origin")).toBe("https://civis.example.app");
  const evil = await H(new Request(`${B}/api/me`, { method: "OPTIONS", headers: { origin: "https://evil.example" } })); expect(evil.headers.get("access-control-allow-origin")).toBe("null");
  expect((await (await H(new Request(`${B}/health`))).json())).toEqual({ ok: true }); expect((await H(new Request(`${B}/nothing`))).status).toBe(404);
  const res = await H(new Request(`${B}/api/me`, { method: "POST", headers: { authorization: "Bearer " + admin } })); expect(res.headers.get("cache-control")).toBe("no-store");
});

test("email notices: queued for institutions with an email, sent through the email service, retried, never twice", async () => {
  const { flushEmail } = await import("../functions/civis/email.ts");
  await ctx.db.q("update civis.institutions set email='ops@gasabo.example.rw' where id=$1", [gasaboId]);
  const d = (await one("select id from civis.districts where name='Gasabo'")).id, s = (await one("select id from civis.sectors where district_id=$1 order by id offset 5 limit 1", [d])).id;
  await createReport(ctx, { phone: P(31), lang: "en", typeCode: "fire", districtId: d, sectorId: s, severity: "danger", injuries: "yes", cell: "M" });
  const q = await ctx.db.q("select to_email, subject, body from civis.email_outbox where to_email='ops@gasabo.example.rw'"); expect(q.length).toBeGreaterThanOrEqual(1);
  expect(q[0].subject).toContain("CIVIS HIGH"); expect(q[0].body).toContain("Sign in to the CIVIS dashboard"); expect(JSON.stringify(q)).not.toContain(P(31));   // no citizen number in the email
  expect((await call("emails", {}, officer)).status).toBe(403); expect((await call("emails", {}, admin)).data.length).toBeGreaterThan(0);
  expect((await flushEmail(ctx, null)).sent).toBe(0);                                       // no email service configured: nothing sent, nothing lost
  const seen: string[] = []; const ok = { send: async (to: string, sub: string) => { seen.push(to + "|" + sub); await new Promise((r) => setTimeout(r, 10)); return { ok: true, info: "{}" }; } };
  const pend = (await one("select count(*)::int n from civis.email_outbox where status='pending'")).n;
  await Promise.all([flushEmail(ctx, ok, 50), flushEmail(ctx, ok, 50), flushEmail(ctx, ok, 50)]); expect(seen.length).toBe(pend);   // three workers at once: each email once
  await ctx.db.q("insert into civis.email_outbox(to_email,subject,body) values ('bad@x.rw','t','b')");
  const bad = { send: async () => ({ ok: false, info: "boom" }) };
  for (let i = 0; i < 5; i++) { await ctx.db.q("update civis.email_outbox set retry_at=now()"); await flushEmail(ctx, bad); }
  expect(await one("select status, attempts from civis.email_outbox where to_email='bad@x.rw'")).toEqual({ status: "failed", attempts: 5 });
  await ctx.db.q("update civis.institutions set email='' where id=$1", [gasaboId]);
});

test("map data: counts per district, open and urgent; officers see only their own", async () => {
  const a = (await call("mapData", {}, admin)).data; expect(a.length).toBe(30); expect(a.find((x: any) => x.name === "Gasabo").total).toBeGreaterThan(0);
  const g = a.find((x: any) => x.name === "Gasabo"); expect(g.open).toBeLessThanOrEqual(g.total); expect(g.high).toBeLessThanOrEqual(g.open); expect(a.find((x: any) => x.name === "Rubavu").total).toBe(0);
  const o = (await call("mapData", {}, officer)).data; expect(o.length).toBe(30); expect(o.reduce((n: number, x: any) => n + x.total, 0)).toBeLessThanOrEqual(a.reduce((n: number, x: any) => n + x.total, 0));
  const r = (await call("mapData", {}, other)).data; expect(r.reduce((n: number, x: any) => n + x.total, 0)).toBe(0);                  // Rubavu's officer has no reports
  expect((await call("mapData", {})).status).toBe(401);
});
