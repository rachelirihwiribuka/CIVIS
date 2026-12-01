// The web side: turns HTTP requests into engine calls. No Deno or Bun specifics here, so the same code is tested and deployed.
import { createHash, timingSafeEqual } from "node:crypto";
import type { Ctx } from "./types.ts";
import { Invalid } from "./types.ts";
import { OPS, Forbidden, reportsCsv } from "./api.ts";
import { checkNewPassword, createUser, login, logout, userOfToken, type User } from "./auth.ts";
import { escalateOverdue } from "./core.ts";
import { flushEmail, type EmailSender } from "./email.ts";
import { flushSms, type SmsSender } from "./sms.ts";
import { handle as ussd } from "./ussd.ts";

export interface Deps {
  ctx: Ctx; sender: SmsSender | null; emailSender?: EmailSender | null;
  env: { ussdSecret: string; setupSecret: string; cronSecret: string; allowedOrigin: string };
  waitUntil: (p: Promise<any>) => void;
}
const same = (a: string, b: string) => { const x = createHash("sha256").update(a).digest(), y = createHash("sha256").update(b).digest(); return a.length > 0 && b.length > 0 && timingSafeEqual(x, y); };
const MAX_BODY = 20_000;

export function makeHandler(d: Deps) {
  const cors = (req: Request): Record<string, string> => {
    const o = req.headers.get("origin") ?? "", allowed = d.env.allowedOrigin.split(",").map((s) => s.trim()).filter(Boolean);
    const ok = !allowed.length || allowed.includes("*") || allowed.includes(o);
    return { "access-control-allow-origin": ok ? (allowed.length && !allowed.includes("*") ? o : "*") : "null", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, OPTIONS", vary: "origin" };
  };
  const json = (req: Request, body: any, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...cors(req) } });
  const ip = (req: Request) => (req.headers.get("x-forwarded-for") ?? req.headers.get("cf-connecting-ip") ?? "?").split(",")[0].trim();
  const bearer = (req: Request) => (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const flushLater = () => d.waitUntil(flushSms(d.ctx, d.sender).catch((e) => console.error("sms flush", e)));
  const flushEmailLater = () => d.waitUntil(flushEmail(d.ctx, d.emailSender ?? null).catch((e) => console.error("email flush", e)));

  return async function handler(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/(functions\/v1\/)?civis(?=\/|$)/, "") || "/";
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    try {
      if (path === "/health") return json(req, { ok: true });

      // ---- Africa's Talking USSD callback: the secret is part of the address, because the telco cannot sign requests
      const m = path.match(/^\/ussd\/([^/]+)$/);
      if (m && req.method === "POST") {
        if (!same(decodeURIComponent(m[1]), d.env.ussdSecret)) return new Response("Not found", { status: 404 });
        let reply: string;
        try {
          const f = new URLSearchParams(await req.text());
          reply = await ussd(d.ctx, f.get("phoneNumber") ?? "", (f.get("text") ?? "").slice(0, 400), f.get("sessionId") || null);
        } catch (e) { console.error("USSD error", e); reply = "END Service temporarily unavailable. Please try again."; }
        flushLater(); flushEmailLater();
        return new Response(reply, { headers: { "content-type": "text/plain; charset=utf-8", ...cors(req) } });   // CORS only so the browser test page can read it; Africa's Talking does not need it
      }

      // ---- timer: escalation + SMS retries + housekeeping (called every few minutes by a Supabase scheduled job)
      if (path === "/cron/tick" && req.method === "POST") {
        if (!same(req.headers.get("x-cron-secret") ?? "", d.env.cronSecret)) return new Response("Not found", { status: 404 });
        const escalated = await escalateOverdue(d.ctx), sms = await flushSms(d.ctx, d.sender, 100), email = await flushEmail(d.ctx, d.emailSender ?? null, 100);
        await d.ctx.db.q("delete from civis.sessions where expires_at < now()"); await d.ctx.db.q("delete from civis.ussd_sessions where created_at < now() - interval '1 day'");
        await d.ctx.db.q("delete from civis.login_attempts where at < now() - interval '1 day'");
        return json(req, { ok: true, escalated, sms, email });
      }

      const am = path.match(/^\/api\/([A-Za-z]+)$/);
      if (!am) return json(req, { ok: false, error: "Not found" }, 404);
      const op = am[1];
      let body: any = {};
      if (req.method === "POST") {
        const txt = await req.text(); if (txt.length > MAX_BODY) return json(req, { ok: false, error: "Request too large" }, 413);
        try { body = txt ? JSON.parse(txt) : {}; } catch { return json(req, { ok: false, error: "Bad request" }, 400); }
      } else if (req.method === "GET") body = Object.fromEntries(url.searchParams);
      else return json(req, { ok: false, error: "Not found" }, 404);

      if (op === "login") {
        const r = await login(d.ctx, body.username, body.password, ip(req));
        if ("error" in r) return json(req, { ok: false, error: r.error }, r.status);
        return json(req, { ok: true, data: { token: r.token, username: r.user.username, role: r.user.role, must_change: r.user.must_change } });
      }
      if (op === "setup") {   // creates the FIRST administrator, once, with the secret you set in Supabase. Afterwards it refuses.
        if (!same(String(body.secret ?? ""), d.env.setupSecret)) return json(req, { ok: false, error: "Not found" }, 404);
        if ((await d.ctx.db.q("select 1 from civis.users limit 1")).length) return json(req, { ok: false, error: "Setup is already done" }, 400);
        checkNewPassword(body.password);
        const admin = (await d.ctx.db.q<any>("select id from civis.institutions where name='CIVIS Administrator'"))[0];
        await createUser(d.ctx, body.username, body.password, admin.id, "super_admin");
        return json(req, { ok: true, data: { ok: true } });
      }

      const token = bearer(req), user: User | null = await userOfToken(d.ctx, token);
      if (!user) return json(req, { ok: false, error: "Not signed in", expired: true }, 401);
      if (op === "logout") { await logout(d.ctx, token); return json(req, { ok: true, data: { ok: true } }); }
      if (op === "reportsCsv") {
        const csv = await reportsCsv(d.ctx, user, body);
        return new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="incidents.csv"', ...cors(req) } });
      }
      const o = OPS[op]; if (!o || !Object.prototype.hasOwnProperty.call(OPS, op)) return json(req, { ok: false, error: "Unknown action" }, 404);
      if (o.admin && user.role !== "super_admin") return json(req, { ok: false, error: "Administrators only" }, 403);
      if (user.must_change && !["me", "password", "logout"].includes(op)) return json(req, { ok: false, error: "Change your password first", must_change: true }, 403);
      const data = await o.fn(d.ctx, user, body, token);
      if (["setStatus", "reroute", "addRule", "runEscalation"].includes(op)) { flushLater(); flushEmailLater(); }
      return json(req, { ok: true, data });
    } catch (e) {
      if (e instanceof Invalid) return json(req, { ok: false, error: e.message }, 400);
      if (e instanceof Forbidden) return json(req, { ok: false, error: e.message }, 403);
      console.error("API error", e); return json(req, { ok: false, error: "Something went wrong. Please try again." }, 500);
    }
  };
}
