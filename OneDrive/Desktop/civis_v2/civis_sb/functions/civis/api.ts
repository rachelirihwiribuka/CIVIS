// The officer/admin API. Every operation: (ctx, user, args) -> data. Errors are thrown as Invalid (400) or Forbidden (403).
import type { Ctx } from "./types.ts";
import { Invalid } from "./types.ts";
import { PLACEHOLDER, escalateOverdue, explainReport, isRwandaPhone, maskPhone, normalizePhone, reroute, summary, updateStatus } from "./core.ts";
import { accountabilityIndex, MIN_ASSIGNED, MIN_FEEDBACK, WEIGHTS } from "./accountability.ts";
import { METHOD, WEEKS, runForecast } from "./forecast.ts";
import { USERNAME_RE, changePassword, createUser, resetPassword, type User } from "./auth.ts";

export class Forbidden extends Error { }
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/, CODE_RE = /^[A-Z0-9][A-Z0-9-]{2,19}$/, TYPES = ["national", "province", "city", "district", "sector"];
const int = (v: any, what: string) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new Invalid(what + " is not valid"); return n; };
const str = (v: any, max = 200) => String(v ?? "").trim().slice(0, max);
function contact(phone: any, email: any) {
  let p = phone ? normalizePhone(String(phone)) : ""; if (p && !isRwandaPhone(p)) throw new Invalid("Phone must be a Rwandan number, e.g. 0788123456");
  const e = str(email, 120); if (e && !EMAIL_RE.test(e)) throw new Invalid("Email address looks wrong"); return { phone: p, email: e };
}
/** Stops spreadsheet formula injection from text typed by citizens. */
export const csvSafe = (v: any) => (typeof v === "string" && /^[=+\-@\t\r]/.test(v) ? "'" + v : v);
async function canTouch(ctx: Ctx, u: User, rid: number) {
  if (u.role === "super_admin") return;
  const ok = await ctx.db.q("select 1 from civis.assignments where institution_id=$1 and report_id=(select coalesce(cluster_id,id) from civis.reports where id=$2)", [u.institution_id, rid]);
  if (!ok.length) throw new Forbidden("This report is not assigned to your institution");
}
async function reportRows(ctx: Ctx, u: User, f: any) {
  const args: any[] = [u.institution_id ?? 0]; const where: string[] = ["r.cluster_id is null"];
  if (u.role === "super_admin") where.push("true"); else { args.push(u.institution_id); where.push(`r.id in (select report_id from civis.assignments where institution_id=$${args.length})`); }
  for (const [col, key, vals] of [["r.status", "status", null], ["r.type_code", "type", null], ["r.urgency_level", "level", ["HIGH", "MEDIUM", "LOW"]]] as any) {
    const v = str(f?.[key], 40); if (v) { if (vals && !vals.includes(v)) throw new Invalid("Unknown " + key); args.push(v); where.push(`${col}=$${args.length}`); }
  }
  if (f?.institution_id && u.role === "super_admin") { args.push(int(f.institution_id, "Institution")); where.push(`r.id in (select report_id from civis.assignments where institution_id=$${args.length})`); }
  const rows = await ctx.db.q<any>(
    `select r.id, r.ref, r.type_code, it.label_en as type, r.urgency_score, r.urgency_level, r.status, r.escalated, r.injuries, r.severity, r.created_at, r.assigned_at, r.cell, r.landmark,
       case when s.name=$$P then coalesce(r.sector_text,'sector not given') else s.name end as sector, d.name district, i.name institution,
       (select role from civis.assignments where report_id=r.id and institution_id=$1) as my_role,
       (select count(*)::int from civis.report_verifications v where v.report_id=r.id and v.vote='confirm') as confirmations,
       (select count(*)::int from civis.report_verifications v where v.report_id=r.id and v.vote='dispute') as disputes,
       (select count(*)::int + 1 from civis.reports x where x.cluster_id=r.id) as citizens
     from civis.reports r join civis.sectors s on s.id=r.sector_id join civis.districts d on d.id=r.district_id join civis.incident_types it on it.code=r.type_code
     left join civis.institutions i on i.id=r.institution_id where ${where.join(" and ")}
     order by (r.status='RESOLVED'), r.urgency_score desc, r.created_at limit 1000`.replace("$$P", "'" + PLACEHOLDER + "'"), args);
  return rows;
}

type Op = { admin?: boolean; fn: (ctx: Ctx, u: User, a: any, tok: string) => Promise<any> };
export const OPS: Record<string, Op> = {
  me: { fn: async (ctx, u) => {
    const inst = u.institution_id ? (await ctx.db.q<any>("select id, code, name, type, phone, email from civis.institutions where id=$1", [u.institution_id]))[0] : null;
    return { username: u.username, role: u.role, must_change: u.must_change, institution: inst, counts: await counts(ctx, u.role === "super_admin" ? null : u.institution_id) };   // the administrator sees the whole country
  } },
  password: { fn: async (ctx, u, a, tok) => { await changePassword(ctx, u.id, a?.old_password, a?.new_password, tok); return { ok: true }; } },
  myContact: { fn: async (ctx, u, a) => {
    if (!u.institution_id) throw new Invalid("Administrators have no institution profile");
    const c = contact(a?.phone, a?.email); await ctx.db.q("update civis.institutions set phone=$2, email=$3 where id=$1", [u.institution_id, c.phone, c.email]); return { ok: true };
  } },
  reports: { fn: (ctx, u, a) => reportRows(ctx, u, a) },
  reportGet: { fn: async (ctx, u, a) => {
    const rid = int(a?.id, "Report"); await canTouch(ctx, u, rid);
    const r = (await ctx.db.q<any>("select r.*, it.label_en as type from civis.reports r join civis.incident_types it on it.code=r.type_code where r.id=$1", [rid]))[0];
    if (!r) throw new Invalid("Not found");
    const history = await ctx.db.q("select status,note,actor,at from civis.report_history where report_id=$1 order by id", [rid]);
    const assigned = await ctx.db.q("select i.name, a.role from civis.assignments a join civis.institutions i on i.id=a.institution_id where report_id=$1", [rid]);
    return { ref: r.ref, type: r.type, status: r.status, severity: r.severity, injuries: r.injuries, cell: r.cell, landmark: r.landmark, community: await summary(ctx.db, rid), explanation: await explainReport(ctx.db, r.cluster_id ?? r.id), history, assigned, reporter: maskPhone(r.phone) };
  } },
  setStatus: { fn: async (ctx, u, a) => { const rid = int(a?.id, "Report"); await canTouch(ctx, u, rid); await updateStatus(ctx, rid, str(a?.status, 20), str(a?.note, 300), u.username); return { ok: true }; } },
  reroute: { fn: async (ctx, u, a) => { const rid = int(a?.id, "Report"); await canTouch(ctx, u, rid); await reroute(ctx, rid, int(a?.institution_id, "Institution"), str(a?.reason, 300), u.username); return { ok: true }; } },
  institutions: { fn: (ctx) => ctx.db.q("select id, name, type from civis.institutions where active and name<>'CIVIS Administrator' order by name") },
  districts: { fn: (ctx) => ctx.db.q("select id, name from civis.districts order by name") },
  types: { fn: (ctx) => ctx.db.q("select code, label_en, label_rw, label_fr, base_score, dup_hours, active, sort from civis.incident_types order by sort, code") },
  stats: { fn: async (ctx, u) => {
    const v = u.role === "super_admin" ? { w: "true", a: [] as any[] } : { w: "r.id in (select report_id from civis.assignments where institution_id=$1)", a: [u.institution_id] };
    const q = (sql: string) => ctx.db.q<any>(sql.replaceAll("{vis}", v.w), v.a);
    return {
      by_status: await q("select status k, count(*)::int n from civis.reports r where cluster_id is null and {vis} group by 1"),
      by_type: await q("select it.label_en k, count(*)::int n from civis.reports r join civis.incident_types it on it.code=r.type_code where cluster_id is null and {vis} group by 1 order by n desc"),
      performance: await q(`select i.name institution, count(*)::int total, count(*) filter (where r.status='RESOLVED')::int resolved,
          round(avg(case when r.resolved_at is not null then extract(epoch from (r.resolved_at - r.created_at))/3600 end)::numeric,1)::float avg_hours,
          count(*) filter (where r.escalated)::int escalated from civis.reports r join civis.institutions i on i.id=r.institution_id
          where r.cluster_id is null and {vis} group by 1 order by total desc`),
      verification: (await q(`select coalesce(count(*) filter (where v.vote='confirm'),0)::int confirm, coalesce(count(*) filter (where v.vote='dispute'),0)::int dispute, count(distinct v.report_id)::int reports_with_answers
          from civis.report_verifications v join civis.reports r on r.id=v.report_id where {vis}`))[0],
      hot_sectors: await q(`select s.name sector, d.name district, count(*)::int n from civis.reports r join civis.sectors s on s.id=r.sector_id join civis.districts d on d.id=r.district_id where {vis} group by 1,2 order by n desc limit 5`),
    };
  } },
  mapData: { fn: async (ctx, u) => {   // per district: how many reports, how many open, and the worst open urgency. Same visibility rule as the report list.
    const v = u.role === "super_admin" ? { w: "true", a: [] as any[] } : { w: "r.id in (select report_id from civis.assignments where institution_id=$1)", a: [u.institution_id] };
    return ctx.db.q<any>(`select d.id, d.name,
        count(r.id)::int as total,
        count(r.id) filter (where r.status<>'RESOLVED')::int as open,
        count(r.id) filter (where r.status<>'RESOLVED' and r.urgency_level='HIGH')::int as high,
        count(r.id) filter (where r.status<>'RESOLVED' and r.urgency_level='MEDIUM')::int as medium,
        count(r.id) filter (where r.created_at > now() - interval '24 hours')::int as last_24h
      from civis.districts d left join civis.reports r on r.district_id=d.id and r.cluster_id is null and ${v.w}
      group by d.id, d.name order by d.name`, v.a);
  } },
  // ----- weekly forecast (a PREDICTION, shown separately from real incidents)
  forecast: { fn: async (ctx, u) => {
    const week = (await ctx.db.q<any>("select to_char(date_trunc('week', now() at time zone 'Africa/Kigali'), 'YYYY-MM-DD') w"))[0].w;
    const args: any[] = [week]; let vis = "";
    if (u.role !== "super_admin") { args.push(u.institution_id ?? 0); vis = "and exists (select 1 from civis.routing_rules rr where rr.institution_id=$2 and rr.type_code=f.type_code and (rr.district_id is null or rr.district_id=f.district_id))"; }   // an officer sees the forecast for what their institution is responsible for
    const rows = await ctx.db.q<any>(
      `select d.name district, it.label_en type, f.expected::float, f.p_any::float, f.trend, f.risk, f.incidents_used, f.weeks_used
       from civis.weekly_forecasts f join civis.districts d on d.id=f.district_id join civis.incident_types it on it.code=f.type_code
       where f.week_start=$1::date ${vis} order by (f.risk='HIGH') desc, (f.risk='MEDIUM') desc, f.expected desc limit 200`, args);
    const run = (await ctx.db.q<any>("select series, backtest_points, model_mae::float, naive_mae::float, generated_at from civis.forecast_runs where week_start=$1::date", [week]))[0] ?? null;
    return { week_start: week, rows, run, method: METHOD,
      how: `For each district and incident type, CIVIS takes the last ${WEEKS} complete weeks of real incidents (duplicates merged), smooths them so recent weeks count more, and predicts the expected number for this week. 'Chance' is the probability of at least one incident. Combinations with fewer than 3 incidents in ${WEEKS} weeks get no prediction. It does not know the weather or events. Predictions are not confirmed incidents.`,
      accuracy: run && run.backtest_points ? `Tested on past weeks (${run.backtest_points} tests): average error ${run.model_mae} incidents per week, against ${run.naive_mae} for the simple guess "same as last week". Only combinations that had incidents are tested.` : "Not enough history yet to measure accuracy. Treat these predictions with extra care." };
  } },
  accountability: { fn: async (ctx, u) => {
    const h = ctx.cfg.escalationHours, args: any[] = [h.HIGH, h.MEDIUM, h.LOW]; let vis = "";
    if (u.role !== "super_admin") { args.push(u.institution_id ?? 0); vis = "and i.id=$4"; }   // an officer sees only their own institution
    const rows = await ctx.db.q<any>(
      `select i.id, i.name, count(*)::int assigned,
         count(*) filter (where ack.at is not null)::int acknowledged,
         count(*) filter (where r.status='RESOLVED')::int resolved,
         count(*) filter (where r.status<>'RESOLVED')::int pending,
         count(*) filter (where ack.at is null and r.status<>'RESOLVED' and r.assigned_at < now() - make_interval(hours => case r.urgency_level when 'HIGH' then $1::int when 'MEDIUM' then $2::int else $3::int end))::int overdue,
         round((avg(extract(epoch from (ack.at - r.assigned_at))/3600) filter (where ack.at is not null))::numeric, 1)::float avg_response_h,
         round((avg(extract(epoch from (r.resolved_at - r.created_at))/3600) filter (where r.resolved_at is not null))::numeric, 1)::float avg_resolution_h
       from civis.reports r join civis.institutions i on i.id=r.institution_id
       left join lateral (select min(x.at) at from civis.report_history x where x.report_id=r.id and x.status in ('IN_PROGRESS','RESOLVED') and x.actor not in ('system','citizen') and x.at >= r.assigned_at) ack on true
       where r.cluster_id is null ${vis} group by i.id, i.name order by i.name`, args);
    const fb = await ctx.db.q<any>(
      `select r.institution_id iid, count(*)::int n, count(*) filter (where f.outcome='resolved')::int ok, count(*) filter (where f.outcome='partial')::int partial, count(*) filter (where f.outcome='not_resolved')::int bad
       from civis.report_feedback f join civis.reports r on r.id=f.report_id group by 1`);
    const wk = await ctx.db.q<any>(
      `select r.institution_id iid, to_char(date_trunc('week', r.created_at at time zone 'Africa/Kigali'), 'YYYY-MM-DD') week, count(*)::int assigned, count(*) filter (where r.status='RESOLVED')::int resolved
       from civis.reports r where r.cluster_id is null and r.institution_id is not null and r.created_at > now() - interval '8 weeks' group by 1, 2 order by 2`);
    const out = rows.map((r: any) => {
      const f = fb.find((x: any) => x.iid === r.id) ?? { n: 0, ok: 0, partial: 0, bad: 0 };
      const idx = accountabilityIndex({ assigned: r.assigned, acknowledged: r.acknowledged, resolved: r.resolved, overdue: r.overdue, avgResponseH: r.avg_response_h, feedback: f });
      return { institution_id: r.id, institution: r.name, assigned: r.assigned, acknowledged: r.acknowledged, resolved: r.resolved, pending: r.pending, overdue: r.overdue,
        avg_response_h: r.avg_response_h, avg_resolution_h: r.avg_resolution_h, feedback: f, index: idx, weekly: wk.filter((x: any) => x.iid === r.id).map((x: any) => ({ week: x.week, assigned: x.assigned, resolved: x.resolved })) };
    });
    return { institutions: out,
      explain: { weights: WEIGHTS, min_assigned: MIN_ASSIGNED, min_feedback: MIN_FEEDBACK,
        text: "Acknowledged = an officer changed the status (in progress or resolved) after the report was assigned. Response time = assignment until that first officer action. Resolution time = report created until resolved. Overdue = still not acknowledged after 2 h (HIGH), 24 h (MEDIUM) or 72 h (LOW). Satisfaction comes only from citizen feedback after resolution. The index is a transparent summary of these numbers; it is not proof of good or bad service on its own, and weekly figures count reports by the week they were made." } };
  } },
  // ----- administrators only
  sms: { admin: true, fn: async (ctx) => (await ctx.db.q<any>("select id, to_phone, kind, message, status, attempts, created_at, sent_at from civis.sms_outbox order by id desc limit 50")).map((r) => ({ ...r, to_phone: maskPhone(r.to_phone) })) },
  emails: { admin: true, fn: (ctx) => ctx.db.q("select id, to_email, subject, status, attempts, created_at, sent_at from civis.email_outbox order by id desc limit 200") },
  adminInstitutions: { admin: true, fn: async (ctx) => {
    const ins = await ctx.db.q<any>("select i.id, i.code, i.name, i.type, i.phone, i.email, i.parent_id, i.active, p.name as parent from civis.institutions i left join civis.institutions p on p.id=i.parent_id order by i.id");
    const users = await ctx.db.q<any>("select id, username, must_change, institution_id, last_login, disabled from civis.users order by id");
    const open = await ctx.db.q<any>("select a.institution_id, count(*)::int n from civis.assignments a join civis.reports r on r.id=a.report_id where r.cluster_id is null and r.status<>'RESOLVED' group by 1");
    return ins.map((i) => { const us = users.filter((x) => x.institution_id === i.id); const ll = us.map((x) => x.last_login).filter(Boolean).sort().pop() ?? null;
      return { ...i, users: us, open: open.find((o) => o.institution_id === i.id)?.n ?? 0, last_login: ll, never_signed_in: !ll }; });
  } },
  newInstitution: { admin: true, fn: async (ctx, _u, a) => {
    const name = str(a?.name, 80); if (name.length < 3) throw new Invalid("Institution name is too short");
    if (!TYPES.includes(a?.type)) throw new Invalid("Unknown institution type");
    if ((await ctx.db.q("select 1 from civis.institutions where lower(name)=lower($1)", [name])).length) throw new Invalid("An institution with this name already exists");
    const parent = a?.parent_id ? int(a.parent_id, "Parent") : null; if (parent && !(await ctx.db.q("select 1 from civis.institutions where id=$1", [parent])).length) throw new Invalid("Parent institution not found");
    const c = contact(a?.phone, a?.email); const code = str(a?.code, 20).toUpperCase();
    if (code && !CODE_RE.test(code)) throw new Invalid("Institution ID: 3-20 characters, letters, numbers and dashes (e.g. WASAC-01)");
    if (code && (await ctx.db.q("select 1 from civis.institutions where code=$1", [code])).length) throw new Invalid("That institution ID is already used");
    return ctx.db.tx(async (t) => {
      const tc: Ctx = { ...ctx, db: t };
      const id = (await t.q<any>("insert into civis.institutions(code,name,type,phone,email,parent_id) values ($1,$2,$3,$4,$5,$6) returning id", [code || "TMP-" + Date.now(), name, a.type, c.phone, c.email, parent]))[0].id;
      const final = code || "INS-" + String(id).padStart(3, "0");
      if (!code) await t.q("update civis.institutions set code=$2 where id=$1", [id, final]);
      await createUser(tc, a?.username, a?.password, id);
      return { id, code: final };
    });
  } },
  editInstitution: { admin: true, fn: async (ctx, _u, a) => {
    const id = int(a?.id, "Institution"); const cur = (await ctx.db.q<any>("select * from civis.institutions where id=$1", [id]))[0]; if (!cur) throw new Invalid("Institution not found");
    const name = str(a?.name, 80); if (name.length < 3) throw new Invalid("Institution name is too short");
    if (cur.name === "CIVIS Administrator" && name !== cur.name) throw new Invalid("The CIVIS Administrator name is used by the system and cannot be renamed");
    if (!TYPES.includes(a?.type)) throw new Invalid("Unknown institution type");
    if ((await ctx.db.q("select 1 from civis.institutions where lower(name)=lower($1) and id<>$2", [name, id])).length) throw new Invalid("Another institution already has this name");
    const parent = a?.parent_id ? int(a.parent_id, "Parent") : null;
    if (parent) {   // no escalation loops: A -> B -> A
      if (parent === id) throw new Invalid("An institution cannot escalate to itself");
      let node: number | null = parent; const seen = new Set<number>();
      while (node) { if (node === id) throw new Invalid("That choice would create an escalation loop"); if (seen.has(node)) break; seen.add(node);
        const row = (await ctx.db.q<any>("select parent_id from civis.institutions where id=$1", [node]))[0]; if (!row) throw new Invalid("Parent institution not found"); node = row.parent_id; }
    }
    const c = contact(a?.phone, a?.email), code = str(a?.code, 20).toUpperCase();
    if (!CODE_RE.test(code)) throw new Invalid("Institution ID: 3-20 characters, letters, numbers and dashes (e.g. WASAC-01)");
    if ((await ctx.db.q("select 1 from civis.institutions where code=$1 and id<>$2", [code, id])).length) throw new Invalid("That institution ID is already used");
    const active = a?.active === undefined ? cur.active : !!a.active; if (cur.name === "CIVIS Administrator" && !active) throw new Invalid("The CIVIS Administrator cannot be switched off");
    await ctx.db.q("update civis.institutions set name=$2,type=$3,phone=$4,email=$5,parent_id=$6,code=$7,active=$8 where id=$1", [id, name, a.type, c.phone, c.email, parent, code, active]); return { ok: true };
  } },
  renameUser: { admin: true, fn: async (ctx, _u, a) => {
    const un = str(a?.username, 40).toLowerCase(); if (!USERNAME_RE.test(un)) throw new Invalid("Username: 3-30 characters, letters, numbers, . _ -");
    const id = int(a?.id, "User"); if ((await ctx.db.q("select 1 from civis.users where lower(username)=$1 and id<>$2", [un, id])).length) throw new Invalid("That username is already taken");
    if (!(await ctx.db.q("update civis.users set username=$2 where id=$1 returning id", [id, un])).length) throw new Invalid("User not found"); return { ok: true };
  } },
  newUser: { admin: true, fn: async (ctx, _u, a) => { const iid = int(a?.institution_id, "Institution"); if (!(await ctx.db.q("select 1 from civis.institutions where id=$1", [iid])).length) throw new Invalid("Institution not found"); return { id: await createUser(ctx, a?.username, a?.password, iid) }; } },
  resetPassword: { admin: true, fn: async (ctx, _u, a) => { await resetPassword(ctx, int(a?.id, "User"), a?.password); return { ok: true }; } },
  setUserDisabled: { admin: true, fn: async (ctx, u, a) => {
    const id = int(a?.id, "User"), dis = !!a?.disabled; if (id === u.id && dis) throw new Invalid("You cannot switch off your own login");
    if (dis) { const left = (await ctx.db.q<any>("select count(*)::int n from civis.users where role='super_admin' and not disabled and id<>$1", [id]))[0].n; const t = (await ctx.db.q<any>("select role from civis.users where id=$1", [id]))[0]; if (t?.role === "super_admin" && !left) throw new Invalid("At least one administrator must stay active"); }
    if (!(await ctx.db.q("update civis.users set disabled=$2 where id=$1 returning id", [id, dis])).length) throw new Invalid("User not found");
    if (dis) await ctx.db.q("delete from civis.sessions where user_id=$1", [id]); return { ok: true };
  } },
  // Remove a login for good. (Switching it off keeps it; this does not.) Its sign-in sessions are deleted with it.
  // Reports keep the username in their history because history stores the name as text.
  removeUser: { admin: true, fn: async (ctx, u, a) => {
    const id = int(a?.id, "User"); if (id === u.id) throw new Invalid("You cannot remove your own login");
    const t = (await ctx.db.q<any>("select role from civis.users where id=$1", [id]))[0]; if (!t) throw new Invalid("User not found");
    if (t.role === "super_admin") { const left = (await ctx.db.q<any>("select count(*)::int n from civis.users where role='super_admin' and not disabled and id<>$1", [id]))[0].n; if (!left) throw new Invalid("At least one administrator must stay active"); }
    await ctx.db.q("delete from civis.users where id=$1", [id]); return { ok: true };
  } },
  rules: { admin: true, fn: (ctx) => ctx.db.q(
    `select rr.id, rr.type_code, it.label_en as type, rr.role, rr.priority, i.name as institution, coalesce(d.name,'All districts') as district
     from civis.routing_rules rr join civis.institutions i on i.id=rr.institution_id join civis.incident_types it on it.code=rr.type_code left join civis.districts d on d.id=rr.district_id
     order by it.sort, (d.name is not null), d.name, rr.role, rr.id`) },
  addRule: { admin: true, fn: async (ctx, u, a) => {
    const type = str(a?.type_code, 40), role = a?.role === "secondary" ? "secondary" : a?.role === "primary" || a?.role === undefined ? "primary" : "";
    if (!role) throw new Invalid("Role must be primary or secondary");
    if (!(await ctx.db.q("select 1 from civis.incident_types where code=$1", [type])).length) throw new Invalid("Unknown incident type");
    const did = a?.district_id ? int(a.district_id, "District") : null; if (did && !(await ctx.db.q("select 1 from civis.districts where id=$1", [did])).length) throw new Invalid("District not found");
    const iid = int(a?.institution_id, "Institution"); if (!(await ctx.db.q("select 1 from civis.institutions where id=$1 and active", [iid])).length) throw new Invalid("Institution not found");
    return ctx.db.tx(async (t) => {
      if (role === "primary") await t.q("update civis.routing_rules set role='secondary' where type_code=$1 and district_id is not distinct from $2 and role='primary'", [type, did]);   // the new main institution takes over; the old one stays as a copy
      const id = (await t.q<any>("insert into civis.routing_rules(type_code,district_id,institution_id,role,priority) values ($1,$2,$3,$4,$5) returning id", [type, did, iid, role, 1]))[0].id;
      let moved = 0;
      if (a?.move_open && role === "primary") {   // hand over reports that are already open in this scope
        const ids = await t.q<any>(`select id from civis.reports where cluster_id is null and status<>'RESOLVED' and type_code=$1 and coalesce(institution_id,0)<>$2 ${did ? "and district_id=$3" : ""}`, did ? [type, iid, did] : [type, iid]);
        for (const r of ids) { await reroute({ ...ctx, db: t }, r.id, iid, "Routing rule changed by administrator", u.username); moved++; }
      }
      return { id, moved };
    });
  } },
  deleteRule: { admin: true, fn: async (ctx, _u, a) => { if (!(await ctx.db.q("delete from civis.routing_rules where id=$1 returning id", [int(a?.id, "Rule")])).length) throw new Invalid("Rule not found"); return { ok: true }; } },
  saveType: { admin: true, fn: async (ctx, _u, a) => {
    const code = str(a?.code, 40).toLowerCase(); if (!/^[a-z][a-z0-9_]{2,29}$/.test(code)) throw new Invalid("Code: 3-30 characters, lowercase letters, numbers and _");
    const en = str(a?.label_en, 40), rw = str(a?.label_rw, 40), fr = str(a?.label_fr, 40); if (!en || !rw || !fr) throw new Invalid("Write the name in English, Kinyarwanda and French");
    const base = Number(a?.base_score), dup = Number(a?.dup_hours), sort = a?.sort === undefined ? 100 : Number(a.sort);
    if (!Number.isInteger(base) || base < 0 || base > 100) throw new Invalid("Base score: a whole number from 0 to 100"); if (!Number.isInteger(dup) || dup < 1 || dup > 168) throw new Invalid("Same-incident window: 1 to 168 hours"); if (!Number.isInteger(sort)) throw new Invalid("Order must be a whole number");
    await ctx.db.q(`insert into civis.incident_types(code,label_en,label_rw,label_fr,base_score,dup_hours,active,sort) values ($1,$2,$3,$4,$5,$6,$7,$8)
      on conflict (code) do update set label_en=$2,label_rw=$3,label_fr=$4,base_score=$5,dup_hours=$6,active=$7,sort=$8`, [code, en, rw, fr, base, dup, a?.active === undefined ? true : !!a.active, sort]); return { ok: true };
  } },
  getSettings: { admin: true, fn: async (ctx) => Object.fromEntries((await ctx.db.q<any>("select k, v from civis.settings")).map((r) => [r.k, r.v])) },
  saveSettings: { admin: true, fn: async (ctx, _u, a) => {   // the only setting for now: the emergency numbers shown to citizens who report danger
    const note = str(a?.emergency_note, 90); await ctx.db.q("insert into civis.settings(k,v) values ('emergency_note',$1) on conflict (k) do update set v=$1", [note]); return { ok: true };
  } },
  runForecast: { admin: true, fn: async (ctx) => runForecast(ctx) },
  runEscalation: { admin: true, fn: async (ctx) => ({ escalated: await escalateOverdue(ctx) }) },
};

async function counts(ctx: Ctx, institutionId: number | null) {
  const args: any[] = []; let sql = `select count(*)::int total, count(*) filter (where r.status<>'RESOLVED')::int open, count(*) filter (where r.status='RESOLVED')::int resolved,
      count(*) filter (where r.status<>'RESOLVED' and r.urgency_level='HIGH')::int high_open, count(*) filter (where a.role<>'primary')::int copies, count(*) filter (where a.role='escalated')::int escalated_in
    from civis.assignments a join civis.reports r on r.id=a.report_id where r.cluster_id is null`;
  if (institutionId) { sql += " and a.institution_id=$1"; args.push(institutionId); } else sql += " and a.role='primary'";   // whole country: each report counted once, through its main assignment
  return (await ctx.db.q<any>(sql, args))[0];
}
export async function reportsCsv(ctx: Ctx, u: User, f: any): Promise<string> {
  const rows = await reportRows(ctx, u, f), head = ["ref", "type", "urgency", "status", "district", "sector", "cell", "landmark", "institution", "citizens", "confirmations", "disputes", "created_at"];
  const esc = (v: any) => { v = csvSafe(v ?? ""); v = String(v instanceof Date ? v.toISOString() : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  return [head.join(","), ...rows.map((r: any) => [r.ref, r.type, r.urgency_level, r.status, r.district, r.sector, r.cell, r.landmark, r.institution, r.citizens, r.confirmations, r.disputes, r.created_at].map(esc).join(","))].join("\n");
}
