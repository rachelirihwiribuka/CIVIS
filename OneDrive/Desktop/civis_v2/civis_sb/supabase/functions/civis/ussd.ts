// USSD menus. Africa's Talking sends the WHOLE input so far (for example "1*1*3*2") on every request,
// so the flow is stateless: we replay the choices each time. Replies start with CON (continue) or END.
import type { Ctx } from "./types.ts";
import { LANGS, T, fill } from "./i18n.ts";
import { PLACEHOLDER, clean, createReport, listVerifiableFor, castVote, normalizePhone } from "./core.ts";

const PAGE = 5, USSD_MAX = 182;
const SEVS: Record<string, string> = { "1": "danger", "2": "serious", "3": "minor" };
const INJS: Record<string, string> = { "1": "yes", "2": "no", "3": "unsure" };
const con = (s: string) => "CON " + s, end = (s: string) => "END " + s;
const menu = (title: string, items: string[], extra = "") => title + "\n" + items.map((x, i) => `${i + 1}. ${x}`).join("\n") + (extra ? "\n" + extra : "");
type Item = { id: any; name: string; [k: string]: any };

// Lists that rarely change are remembered for a minute: every USSD key press would otherwise ask the database again.
const CACHE = new Map<string, { at: number; v: any }>();
export const clearUssdCache = () => CACHE.clear();
async function cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const c = CACHE.get(key); if (c && Date.now() - c.at < 60_000) return c.v;
  const v = await fn(); CACHE.set(key, { at: Date.now(), v }); return v;
}

type Step<V> = { s: "menu" | "bad"; reply: string } | { s: "ok"; v: V };
/** Menu with "0. More" paging. Typing a name searches the list (first letters are enough). */
function paged(nxt: () => string | undefined, title: string, items: Item[], t: any, size = PAGE): Step<Item> {
  let pool = items, page = 0, missed = false;
  for (;;) {
    const n = Math.max(1, Math.ceil(pool.length / size)), start = (page % n) * size, view = pool.slice(start, start + size);
    const tok = nxt();
    if (tok === undefined) return { s: "menu", reply: con(menu((missed ? t.nomatch + "\n" : "") + title, view.map((x) => x.name), n > 1 ? t.more : "")) };
    if (tok === "0" && n > 1) { page++; continue; }
    if (/^\d+$/.test(tok)) { const k = Number(tok); if (k < 1 || k > view.length) return { s: "bad", reply: end(t.invalid) }; return { s: "ok", v: view[k - 1] }; }
    const q = clean(tok).toLowerCase();
    const hits = items.filter((x) => x.name.toLowerCase().startsWith(q)).length ? items.filter((x) => x.name.toLowerCase().startsWith(q)) : items.filter((x) => q && x.name.toLowerCase().includes(q));
    if (!hits.length) { pool = items; page = 0; missed = true; }
    else if (hits.length === 1) return { s: "ok", v: hits[0] };
    else { pool = hits; page = 0; missed = false; }
  }
}
/** Free-text step. "0" = skip. */
function text(nxt: () => string | undefined, prompt: string): Step<string | null> {
  const tok = nxt(); if (tok === undefined) return { s: "menu", reply: con(prompt) };
  return { s: "ok", v: tok === "0" ? null : clean(tok) || null };
}

const typesOf = (ctx: Ctx, lang: string) => cached("types:" + lang, async () =>
  (await ctx.db.q<any>(`select code, label_${lang === "rw" ? "rw" : lang === "fr" ? "fr" : "en"} as name, label_en from civis.incident_types where active order by sort, code`)).map((r) => ({ id: r.code, name: r.name, en: r.label_en })));
const provinces = (ctx: Ctx) => cached("prov", () => ctx.db.q<any>("select id, name from civis.provinces order by id"));
const districts = (ctx: Ctx, pid: number) => cached("dist:" + pid, () => ctx.db.q<any>("select id, name from civis.districts where province_id=$1 order by id", [pid]));
const sectorsOf = (ctx: Ctx, did: number) => cached("sec:" + did, () => ctx.db.q<any>("select id, name from civis.sectors where district_id=$1 order by id", [did]));
const labelOf = async (ctx: Ctx, lang: string, code: string) => (await typesOf(ctx, lang)).find((x) => x.id === code)?.name ?? code;

async function latestOpen(ctx: Ctx, phone: string) {
  return (await ctx.db.q<any>("select * from civis.reports where phone=$1 and status<>'RESOLVED' order by id desc limit 1", [phone]))[0];
}
async function instName(ctx: Ctx, id: number | null) { return id ? (await ctx.db.q<any>("select name from civis.institutions where id=$1", [id]))[0]?.name ?? "-" : "-"; }

export async function handle(ctx: Ctx, phoneRaw: string, input: string, sessionId?: string | null): Promise<string> {
  const phone = normalizePhone(phoneRaw);
  let parts = input ? input.split("*").map((p) => p.trim()) : [];
  // A citizen who already has an open report first sees its status and chooses whether to report again.
  // Whether this phone was "gated" is fixed when the session starts, so menu positions never shift in the middle of a session.
  const last = await latestOpen(ctx, phone);
  let gated = last != null;
  if (sessionId) {
    const s = (await ctx.db.q<any>("select gated from civis.ussd_sessions where session_id=$1", [sessionId]))[0];
    if (s) gated = s.gated;
    else if (!input) await ctx.db.q("insert into civis.ussd_sessions(session_id,gated) values ($1,$2) on conflict do nothing", [sessionId, gated]);
  }
  if (gated && last) {
    const tg = T[last.lang] ?? T.en;
    if (!parts.length) return con(fill(tg.gate, { ref: last.ref, cat: await labelOf(ctx, last.lang, last.type_code), status: tg.statuses[last.status], inst: await instName(ctx, last.institution_id) }));
    if (parts[0] === "2") return end(tg.bye);
    if (parts[0] !== "1") return end(tg.invalid);
    parts = parts.slice(1);
  } else if (gated && parts.length) parts = parts.slice(1);   // the report was resolved during the session: skip the gate answer

  if (!parts.length) return con("CIVIS\n1. English\n2. Kinyarwanda\n3. Francais");
  const lang = LANGS[parts[0]]; if (!lang) return end("Invalid choice.");
  const t = T[lang], rest = parts.slice(1);
  if (!rest.length) return con(t.main);
  if (rest[0] === "1") return report(ctx, phone, lang, t, rest.slice(1));
  if (rest[0] === "2") return status(ctx, phone, lang, t, rest.slice(1));
  if (rest[0] === "3") return verify(ctx, phone, lang, t, rest.slice(1));
  return end(t.invalid);
}

async function place(ctx: Ctx, t: any, nxt: () => string | undefined): Promise<Step<{ province: Item; district: Item; sector: Item; sectorText: string | null }>> {
  const p = paged(nxt, t.province, (await provinces(ctx)) as Item[], t); if (p.s !== "ok") return p as any;
  const d = paged(nxt, t.district, (await districts(ctx, p.v.id)) as Item[], t); if (d.s !== "ok") return d as any;
  const all = (await sectorsOf(ctx, d.v.id)) as Item[], real = all.filter((x) => x.name !== PLACEHOLDER);
  let sector: Item, sectorText: string | null = null;
  if (real.length) { const s = paged(nxt, t.sector, real, t); if (s.s !== "ok") return s as any; sector = s.v; }
  else { sector = all[0]; const s = text(nxt, t.ask_sector); if (s.s !== "ok") return s as any; sectorText = s.v; }   // no sector list for this district yet: the citizen types it
  return { s: "ok", v: { province: p.v, district: d.v, sector, sectorText } };
}

async function report(ctx: Ctx, phone: string, lang: string, t: any, toks: string[]): Promise<string> {
  const it = toks[Symbol.iterator](), nxt = () => { const r = it.next(); return r.done ? undefined : r.value; };
  const ty = paged(nxt, t.cat, (await typesOf(ctx, lang)) as Item[], t); if (ty.s !== "ok") return ty.reply;
  const pl = await place(ctx, t, nxt); if (pl.s !== "ok") return pl.reply;
  const cell = text(nxt, t.ask_cell); if (cell.s !== "ok") return cell.reply;
  const land = text(nxt, t.ask_land); if (land.s !== "ok") return land.reply;
  let tok = nxt(); if (tok === undefined) return con(t.sev); if (!(tok in SEVS)) return end(t.invalid);
  const sev = SEVS[tok], sevLabel = t.sevs[Number(tok) - 1];
  tok = nxt(); if (tok === undefined) return con(t.inj); if (!(tok in INJS)) return end(t.invalid);
  const inj = INJS[tok];
  const { district, sector, sectorText } = pl.v;
  const summary = [ty.v.name, [sectorText || sector.name, cell.v, district.name].filter(Boolean).join(", "), sevLabel].join("\n");
  tok = nxt(); if (tok === undefined) return con(fill(t.confirm, { summary }));
  if (tok === "2") return end(t.cancel); if (tok !== "1") return end(t.invalid);
  const res = await createReport(ctx, { phone, lang, typeCode: ty.v.id, districtId: district.id, sectorId: sector.id, severity: sev, injuries: inj, cell: cell.v, sectorText, landmark: land.v });
  if (res.limited) return end(t.limit);
  let msg = fill(res.duplicate ? t.dup : t.sent, { ref: res.ref!, inst: res.institution! });
  if (sev === "danger" || inj === "yes") {   // the emergency numbers are typed by the administrator (Settings); we never guess them
    const note = (await ctx.db.q<any>("select v from civis.settings where k='emergency_note'"))[0]?.v;
    if (note) msg = (msg + "\n" + note).slice(0, USSD_MAX - 4);
  }
  return end(msg);
}

async function status(ctx: Ctx, phone: string, lang: string, t: any, toks: string[]): Promise<string> {
  if (!toks.length) return con(t.ask_ref);
  const digits = toks[0].replace(/\D/g, "");
  const r = digits && digits.length <= 9 ? (await ctx.db.q<any>("select * from civis.reports where id=$1 and phone=$2", [Number(digits), phone]))[0] : null;
  if (!r) return end(t.nf);
  return end(fill(t.status, { ref: r.ref, cat: await labelOf(ctx, lang, r.type_code), status: t.statuses[r.status], inst: await instName(ctx, r.institution_id) }));
}

function age(created: Date | string) {
  const hrs = (Date.now() - new Date(created).getTime()) / 3.6e6; return hrs >= 24 ? `${Math.floor(hrs / 24)}d` : `${Math.max(1, Math.floor(hrs))}h`;
}
async function verify(ctx: Ctx, phone: string, lang: string, t: any, toks: string[]): Promise<string> {
  const it = toks[Symbol.iterator](), nxt = () => { const r = it.next(); return r.done ? undefined : r.value; };
  const p = paged(nxt, t.province, (await provinces(ctx)) as Item[], t); if (p.s !== "ok") return p.reply;
  const d = paged(nxt, t.district, (await districts(ctx, p.v.id)) as Item[], t); if (d.s !== "ok") return d.reply;
  const all = (await sectorsOf(ctx, d.v.id)) as Item[], real = all.filter((x) => x.name !== PLACEHOLDER);
  let sector = all[0];
  if (real.length) { const s = paged(nxt, t.sector, real, t); if (s.s !== "ok") return s.reply; sector = s.v; }
  const rows = await listVerifiableFor(ctx, phone, sector.id);
  if (!rows.length) return end(t.v_none);
  const labels = await typesOf(ctx, lang), entries: Item[] = rows.map((r) => {
    const cat = labels.find((x) => x.id === r.type_code)?.name ?? r.type_code, where = r.cell || r.sector_text || "-";
    return { id: r.id, what: `${cat}, ${where}`, name: `${cat.slice(0, 9)} ${where.slice(0, 9)} ${age(r.created_at)}` };
  });
  const pick = paged(nxt, t.v_pick, entries, t, 4); if (pick.s !== "ok") return pick.reply;
  const tok = nxt(); if (tok === undefined) return con(fill(t.v_ask, { what: pick.v.what }));
  if (tok !== "1" && tok !== "2") return end(t.invalid);
  const code = await castVote(ctx, phone, pick.v.id, tok === "1" ? "confirm" : "dispute");
  return end(({ ok: t.v_ok, own: t.v_own, duplicate: t.v_dup, closed: t.v_closed, limit: t.v_limit } as any)[code] ?? t.invalid);
}
