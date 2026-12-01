// Core rules of CIVIS: create a report, merge duplicates, score urgency, route to institutions, escalate, verify, queue SMS.
import { createHash } from "node:crypto";
import type { Ctx, Db } from "./types.ts";
import { Invalid } from "./types.ts";

export const SEV_RANK: Record<string, number> = { danger: 0, serious: 1, minor: 2 };
const SEV_PTS: Record<string, number> = { danger: 40, serious: 20, minor: 0 };
const INJ_PTS: Record<string, number> = { yes: 15, unsure: 5, no: 0 };

export function normalizePhone(p: string): string {
  const d = String(p || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  if (d.startsWith("250")) return "+" + d;
  if (d.startsWith("0") && d.length === 10) return "+250" + d.slice(1);
  if (d.length === 9) return "+250" + d;
  return d;
}
export const isRwandaPhone = (p: string) => /^\+250\d{9}$/.test(p);
export const maskPhone = (p: string) => (p.length > 8 ? p.slice(0, 6) + "***" + p.slice(-3) : "***");
export const phoneHash = (cfg: Ctx["cfg"], phone: string) => createHash("sha256").update(cfg.privacySalt + ":" + phone).digest("hex");
export const refOf = (id: number) => "INC-" + String(id).padStart(5, "0");
export const clean = (s: any, n = 30) => String(s ?? "").replace(/[^\p{L}\p{N}\s'.,-]/gu, "").replace(/\s+/g, " ").trim().slice(0, n);

/** Explainable score 0-100: type weight + severity + injuries + corroboration by other citizens. */
export function urgency(base: number, severity: string, injuries: string, nReports: number): { score: number; level: "HIGH" | "MEDIUM" | "LOW" } {
  const score = Math.min(100, base + (SEV_PTS[severity] ?? 0) + (INJ_PTS[injuries] ?? 0) + Math.min(20, 5 * (Math.max(1, nReports) - 1)));
  return { score, level: score >= 70 ? "HIGH" : score >= 40 ? "MEDIUM" : "LOW" };
}

export async function log(t: Db, reportId: number, status: string | null, note: string, actor = "system") {
  await t.q("insert into civis.report_history(report_id,status,note,actor) values ($1,$2,$3,$4)", [reportId, status, note, actor]);
}
export async function instName(t: Db, id: number | null): Promise<string> {
  if (!id) return "-"; const r = await t.q("select name from civis.institutions where id=$1", [id]); return r[0]?.name ?? "-";
}
/** Puts an SMS in the outbox (sent later, after the citizen has their answer). Empty numbers are skipped: no contact, no SMS. */
export async function queueSms(t: Db, phone: string, message: string, kind = "info", reportId: number | null = null) {
  phone = normalizePhone(phone); if (!isRwandaPhone(phone)) return;
  await t.q("insert into civis.sms_outbox(to_phone,kind,message,report_id) values ($1,$2,$3,$4)", [phone, kind, message.slice(0, 300), reportId]);
}
export async function notifyInstitution(t: Db, institutionId: number, text: string, reportId: number | null) {
  const r = await t.q("select phone, email from civis.institutions where id=$1 and active", [institutionId]);
  if (r[0]?.phone) await queueSms(t, r[0].phone, text, "alert", reportId);
  if (r[0]?.email) await queueEmail(t, r[0].email, text, reportId);
}
/** Email notice for an institution. Waits in the outbox; nothing is sent unless an email service is configured. */
export async function queueEmail(t: Db, email: string, text: string, reportId: number | null) {
  const to = String(email || "").trim().toLowerCase(); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return;
  await t.q("insert into civis.email_outbox(to_email,subject,body,report_id) values ($1,$2,$3,$4)", [to, text.slice(0, 90), text.slice(0, 600) + "\n\nSign in to the CIVIS dashboard to act on this report.", reportId]);
}

/** Most specific rule wins (this district beats the whole country). Returns the main institution and the copies. */
export async function route(t: Db, typeCode: string, districtId: number): Promise<{ primary: number; secondary: number[] }> {
  const rules = await t.q<any>(
    `select rr.* from civis.routing_rules rr join civis.institutions i on i.id=rr.institution_id and i.active
     where rr.type_code=$1 and (rr.district_id is null or rr.district_id=$2)
     order by (rr.district_id is null), rr.priority, rr.id`, [typeCode, districtId]);
  let primary: number | null = rules.find((r) => r.role === "primary")?.institution_id ?? null;
  if (primary == null) primary = (await t.q("select id from civis.institutions where name='CIVIS Administrator'"))[0].id;
  const sec: number[] = [];
  for (const r of rules) if (r.role === "secondary" && r.institution_id !== primary && !sec.includes(r.institution_id)) sec.push(r.institution_id);
  return { primary: primary!, secondary: sec };
}

async function clusterUrgency(t: Db, rootId: number) {
  const rows = await t.q<any>(
    `select r.severity, r.injuries, it.base_score from civis.reports r join civis.incident_types it on it.code=r.type_code
     where r.id=$1 or r.cluster_id=$1`, [rootId]);
  const worst = rows.map((r) => r.severity).sort((a, b) => SEV_RANK[a] - SEV_RANK[b])[0];
  const inj = rows.some((r) => r.injuries === "yes") ? "yes" : rows.some((r) => r.injuries === "unsure") ? "unsure" : "no";
  return { ...urgency(rows[0].base_score, worst, inj, rows.length), count: rows.length };
}

export interface NewReport {
  phone: string; lang: string; typeCode: string; districtId: number; sectorId: number; severity: string; injuries: string;
  cell?: string | null; sectorText?: string | null; landmark?: string | null;
}
export interface Created { ref?: string; id?: number; institution?: string; duplicate?: boolean; limited?: boolean; level?: string }

export async function createReport(ctx: Ctx, a: NewReport): Promise<Created> {
  const phone = normalizePhone(a.phone);
  if (!isRwandaPhone(phone)) throw new Invalid("A Rwandan phone number is needed");
  if (!(a.severity in SEV_RANK)) throw new Invalid("Unknown severity");
  if (!(a.injuries in INJ_PTS)) throw new Invalid("Unknown injuries answer");
  return ctx.db.tx(async (t) => {
    // locks: first this phone, then this place+type. Always in this order, so two requests can never wait for each other.
    await t.q("select pg_advisory_xact_lock(hashtext($1))", ["ph:" + phone]);
    await t.q("select pg_advisory_xact_lock(hashtext($1))", ["pl:" + a.typeCode + ":" + a.sectorId]);
    const n = (await t.q("select count(*)::int n from civis.reports where phone=$1 and created_at > now() - interval '24 hours'", [phone]))[0].n;
    if (n >= ctx.cfg.maxReportsPerPhoneDay) return { limited: true };
    const ty = (await t.q<any>("select * from civis.incident_types where code=$1 and active", [a.typeCode]))[0];
    if (!ty) throw new Invalid("Unknown incident type");
    const where = (await t.q<any>("select d.id did, d.name dn, s.name sn from civis.sectors s join civis.districts d on d.id=s.district_id where s.id=$1", [a.sectorId]))[0];
    if (!where || where.did !== a.districtId) throw new Invalid("That sector is not in that district");
    const isPlaceholder = where.sn === PLACEHOLDER;
    const sname = isPlaceholder ? (a.sectorText || "unknown sector") : where.sn;
    const place = [sname, a.cell, where.dn].filter(Boolean).join(", ");
    const locKey = ((a.sectorText || "") + "|" + (a.cell || "")).toLowerCase();   // same sector but another cell = another place
    const dup = (await t.q<any>(
      `select * from civis.reports where cluster_id is null and type_code=$1 and sector_id=$2 and coalesce(loc_key,'')=$3
       and status<>'RESOLVED' and created_at > now() - make_interval(hours => $4) order by id limit 1`,
      [a.typeCode, a.sectorId, locKey, ty.dup_hours]))[0];

    if (dup) {   // ---- the same incident: attach to the existing ticket
      const id = (await t.q<any>(
        `insert into civis.reports(phone,lang,type_code,district_id,sector_id,severity,injuries,status,cluster_id,institution_id,cell,sector_text,landmark,loc_key)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
        [phone, a.lang, a.typeCode, a.districtId, a.sectorId, a.severity, a.injuries, dup.status, dup.id, dup.institution_id, a.cell ?? null, a.sectorText ?? null, a.landmark ?? null, locKey]))[0].id;
      await t.q("update civis.reports set ref=$2 where id=$1", [id, refOf(id)]);
      const u = await clusterUrgency(t, dup.id);
      await t.q("update civis.reports set urgency_score=$2, urgency_level=$3 where id=$1", [dup.id, u.score, u.level]);
      await log(t, dup.id, dup.status, `Duplicate report ${refOf(id)} merged (${u.count} citizens reported)`);
      if (u.level === "HIGH" && dup.urgency_level !== "HIGH")
        for (const r of await t.q<any>("select institution_id from civis.assignments where report_id=$1", [dup.id]))
          await notifyInstitution(t, r.institution_id, `CIVIS HIGH: ${ty.label_en} in ${place} now reported by ${u.count} citizens. Ref ${dup.ref}.`, dup.id);
      const inst = await instName(t, dup.institution_id);
      await queueSms(t, phone, smsText(a.lang, "dup", { ref: refOf(id), inst, other: dup.ref }), "citizen", id);
      return { ref: refOf(id), id, institution: inst, duplicate: true, level: u.level };
    }

    // ---- a new ticket
    const u = urgency(ty.base_score, a.severity, a.injuries, 1);
    const { primary, secondary } = await route(t, a.typeCode, a.districtId);
    const id = (await t.q<any>(
      `insert into civis.reports(phone,lang,type_code,district_id,sector_id,severity,injuries,urgency_score,urgency_level,status,institution_id,assigned_at,cell,sector_text,landmark,loc_key)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ASSIGNED',$10,now(),$11,$12,$13,$14) returning id`,
      [phone, a.lang, a.typeCode, a.districtId, a.sectorId, a.severity, a.injuries, u.score, u.level, primary, a.cell ?? null, a.sectorText ?? null, a.landmark ?? null, locKey]))[0].id;
    const ref = refOf(id);
    await t.q("update civis.reports set ref=$2 where id=$1", [id, ref]);
    await t.q("insert into civis.assignments(report_id,institution_id,role) values ($1,$2,'primary')", [id, primary]);
    for (const s of secondary) await t.q("insert into civis.assignments(report_id,institution_id,role) values ($1,$2,'secondary') on conflict do nothing", [id, s]);
    await log(t, id, "RECEIVED", `Reported via USSD: ${ty.label_en} in ${place}, severity ${a.severity}, injuries ${a.injuries}` + (a.landmark ? `. Landmark: ${a.landmark}` : ""));
    const pn = await instName(t, primary);
    await log(t, id, "ASSIGNED", `Routed to ${pn}` + (secondary.length ? `; copied to ${(await Promise.all(secondary.map((s) => instName(t, s)))).join(", ")}` : ""));
    if (u.level === "HIGH") for (const iid of [primary, ...secondary]) await notifyInstitution(t, iid, `CIVIS HIGH: ${ty.label_en} in ${place}. Ref ${ref}. Please act now.`, id);
    await queueSms(t, phone, smsText(a.lang, "sent", { ref, inst: pn }), "citizen", id);
    return { ref, id, institution: pn, duplicate: false, level: u.level };
  });
}
export const PLACEHOLDER = "Whole district (sector not listed)";

// Short SMS texts for citizens (kept in the engine so the queue can be written inside the same transaction).
const SMS: Record<string, Record<string, string>> = {
  en: { sent: "CIVIS: Report {ref} sent to {inst}. Dial the code and choose 2 to track it.", dup: "CIVIS: Report {ref} received. Handled by {inst}. Same incident as {other}.", status: "CIVIS: Report {ref} is now {status}." },
  rw: { sent: "CIVIS: Ikibazo {ref} cyoherejwe kuri {inst}. Kanda kode ugahitamo 2 ukurikirane.", dup: "CIVIS: Ikibazo {ref} cyakiriwe. Gikurikiranwa na {inst}. Ni kimwe na {other}.", status: "CIVIS: Ikibazo {ref} ubu ni: {status}." },
  fr: { sent: "CIVIS: Signalement {ref} envoye a {inst}. Composez le code et choisissez 2 pour suivre.", dup: "CIVIS: Signalement {ref} recu. Traite par {inst}. Meme incident que {other}.", status: "CIVIS: Signalement {ref} est maintenant {status}." },
};
export function smsText(lang: string, key: string, v: Record<string, string>) {
  const s = (SMS[lang] ?? SMS.en)[key]; return s.replace(/\{(\w+)\}/g, (_, k) => v[k] ?? "");
}
export const STATUS_WORD: Record<string, Record<string, string>> = {
  en: { RECEIVED: "received", ASSIGNED: "assigned", IN_PROGRESS: "in progress", RESOLVED: "resolved" },
  rw: { RECEIVED: "cyakiriwe", ASSIGNED: "cyoherejwe", IN_PROGRESS: "kiri gukemurwa", RESOLVED: "cyakemutse" },
  fr: { RECEIVED: "recu", ASSIGNED: "assigne", IN_PROGRESS: "en cours", RESOLVED: "resolu" },
};

export async function updateStatus(ctx: Ctx, reportId: number, status: string, note: string, actor: string) {
  if (!["ASSIGNED", "IN_PROGRESS", "RESOLVED"].includes(status)) throw new Invalid("Invalid status");
  return ctx.db.tx(async (t) => {
    const r = (await t.q<any>("select id, cluster_id, status from civis.reports where id=$1 for update", [reportId]))[0];
    if (!r) throw new Invalid("Report not found");
    const pid = r.cluster_id ?? r.id;
    await t.q(`update civis.reports set status=$2, resolved_at = case when $2='RESOLVED' then now() else null end where id=$1 or cluster_id=$1`, [pid, status]);
    await log(t, pid, status, note || `Status changed to ${status}`, actor);
    for (const m of await t.q<any>("select id, ref, phone, lang from civis.reports where id=$1 or cluster_id=$1", [pid]))
      await queueSms(t, m.phone, smsText(m.lang, "status", { ref: m.ref, status: (STATUS_WORD[m.lang] ?? STATUS_WORD.en)[status] }), "citizen", m.id);
  });
}

export async function reroute(ctx: Ctx, reportId: number, newInst: number, reason: string, actor: string) {
  if (!String(reason || "").trim()) throw new Invalid("Please give a reason");
  return ctx.db.tx(async (t) => {
    const inst = (await t.q<any>("select id from civis.institutions where id=$1 and active", [newInst]))[0];
    if (!inst) throw new Invalid("Institution not found");
    const r0 = (await t.q<any>("select coalesce(cluster_id,id) pid from civis.reports where id=$1", [reportId]))[0];
    if (!r0) throw new Invalid("Report not found");
    const pid = r0.pid;
    await t.q("update civis.reports set institution_id=$2, status='ASSIGNED', assigned_at=now(), escalated=false, resolved_at=null where id=$1 or cluster_id=$1", [pid, newInst]);
    await t.q("update civis.assignments set role='secondary' where report_id=$1 and role='primary'", [pid]);
    await t.q("insert into civis.assignments(report_id,institution_id,role) values ($1,$2,'primary') on conflict (report_id,institution_id) do update set role='primary'", [pid, newInst]);
    await log(t, pid, "ASSIGNED", `Re-routed to ${await instName(t, newInst)}. Reason: ${reason}`, actor);
    const p = (await t.q<any>("select r.ref, r.urgency_level, it.label_en from civis.reports r join civis.incident_types it on it.code=r.type_code where r.id=$1", [pid]))[0];
    if (p.urgency_level === "HIGH") await notifyInstitution(t, newInst, `CIVIS HIGH: re-routed report ${p.ref} (${p.label_en}). Please act.`, pid);
  });
}

/** Run every few minutes: reports nobody acknowledged go to the parent institution (or the CIVIS administrator). */
export async function escalateOverdue(ctx: Ctx): Promise<number> {
  return ctx.db.tx(async (t) => {
    const admin = (await t.q<any>("select id from civis.institutions where name='CIVIS Administrator'"))[0].id;
    let done = 0;
    for (const [lvl, hours] of Object.entries(ctx.cfg.escalationHours)) {
      const rows = await t.q<any>(
        `select r.id, r.ref, r.type_code, i.parent_id, it.label_en from civis.reports r join civis.institutions i on i.id=r.institution_id
         join civis.incident_types it on it.code=r.type_code
         where r.cluster_id is null and r.status='ASSIGNED' and not r.escalated and r.urgency_level=$1 and r.assigned_at < now() - make_interval(hours => $2)
         for update of r skip locked`, [lvl, hours]);
      for (const r of rows) {
        const target = r.parent_id ?? admin;
        // if the parent already holds a copy, it is promoted to 'escalated' (so it shows as an escalation, not as an ordinary copy)
        await t.q("insert into civis.assignments(report_id,institution_id,role) values ($1,$2,'escalated') on conflict (report_id,institution_id) do update set role='escalated' where civis.assignments.role='secondary'", [r.id, target]);
        await t.q("update civis.reports set escalated=true where id=$1", [r.id]);
        await log(t, r.id, "ASSIGNED", `Escalated to ${await instName(t, target)}: no acknowledgement in ${hours}h`);
        await notifyInstitution(t, target, `CIVIS ESCALATION: ${r.ref} (${r.label_en}) unacknowledged for ${hours}h.`, r.id);
        done++;
      }
    }
    return done;
  });
}

// ---------------- community verification ----------------
export async function summary(t: Db, reportId: number) {
  const r = (await t.q<any>("select count(*) filter (where vote='confirm')::int confirm, count(*) filter (where vote='dispute')::int dispute from civis.report_verifications where report_id=$1", [reportId]))[0];
  return { confirm: r.confirm, dispute: r.dispute };
}
export async function listVerifiableFor(ctx: Ctx, phone: string, sectorId: number, limit = 20) {
  const h = phoneHash(ctx.cfg, phone);
  return ctx.db.q<any>(
    `select r.* from civis.reports r where r.cluster_id is null and r.status<>'RESOLVED' and r.sector_id=$1
     and not exists (select 1 from civis.reports x where (x.id=r.id or x.cluster_id=r.id) and x.phone=$2)
     and not exists (select 1 from civis.report_verifications v where v.report_id=r.id and v.phone_hash=$3)
     order by r.id desc limit $4`, [sectorId, phone, h, limit]);
}
/** Returns 'ok' or why it was refused: invalid, notfound, closed, own, duplicate, limit. A vote is a SIGNAL; it never changes the status. */
export async function castVote(ctx: Ctx, phone: string, reportId: number, vote: string): Promise<string> {
  if (vote !== "confirm" && vote !== "dispute") return "invalid";
  const h = phoneHash(ctx.cfg, phone);
  return ctx.db.tx(async (t) => {
    await t.q("select pg_advisory_xact_lock(hashtext($1))", ["vf:" + h]);
    const r = (await t.q<any>("select * from civis.reports where id=$1", [reportId]))[0];
    if (!r || r.cluster_id != null) return "notfound";
    if (r.status === "RESOLVED") return "closed";
    if ((await t.q("select 1 from civis.reports where (id=$1 or cluster_id=$1) and phone=$2", [reportId, phone])).length) return "own";
    if ((await t.q("select 1 from civis.report_verifications where report_id=$1 and phone_hash=$2", [reportId, h])).length) return "duplicate";
    const n = (await t.q<any>("select count(*)::int n from civis.report_verifications where phone_hash=$1 and created_at > now() - interval '24 hours'", [h]))[0].n;
    if (n >= ctx.cfg.maxVerifsPerPhoneDay) return "limit";
    await t.q("insert into civis.report_verifications(report_id,phone_hash,vote) values ($1,$2,$3)", [reportId, h, vote]);
    const s = await summary(t, reportId);
    await log(t, reportId, r.status, `A citizen ${vote === "confirm" ? "confirmed" : "disputed"} this report. Community total: ${s.confirm} confirm, ${s.dispute} dispute. This is a signal only, not an official confirmation.`, "citizen");
    return "ok";
  });
}
