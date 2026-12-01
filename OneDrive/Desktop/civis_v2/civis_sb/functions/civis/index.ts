// Supabase Edge Function entry point. Deploy with:  supabase functions deploy civis --no-verify-jwt
// (--no-verify-jwt because Africa's Talking cannot send a Supabase token; every officer call is protected by our own sign-in,
//  and the USSD address by a secret.)
import postgres from "https://deno.land/x/postgresjs@v3.4.5/mod.js";
import { makeHandler } from "./handler.ts";
import { africasTalking } from "./sms.ts";
import { resend } from "./email.ts";
import { DEFAULT_CFG, type Db } from "./types.ts";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const sql = postgres(env("SUPABASE_DB_URL"), { max: 4, prepare: false, idle_timeout: 20 });   // prepare:false = works behind Supabase's connection pooler
const wrap = (q: any, inTx = false): Db => { const self: Db = { q: (t, p) => q.unsafe(t, p ?? []), tx: (fn) => inTx ? fn(self) : q.begin((x: any) => fn(wrap(x, true))) }; return self; };   // inside a transaction, tx() joins it (no nested BEGIN)
const db = wrap(sql);

const salt = env("CIVIS_PRIVACY_SALT");
if (salt.length < 16) console.error("CIVIS_PRIVACY_SALT is missing or too short: set a long random secret.");
const at = env("AT_API_KEY") ? africasTalking({ username: env("AT_USERNAME", "sandbox"), apiKey: env("AT_API_KEY"), sandbox: env("AT_SANDBOX", "1") === "1", senderId: env("AT_SENDER_ID") || undefined }) : null;

const mail = env("RESEND_API_KEY") && env("EMAIL_FROM") ? resend({ apiKey: env("RESEND_API_KEY"), from: env("EMAIL_FROM") }) : null;   // optional: email notices

const handler = makeHandler({
  ctx: { db, cfg: DEFAULT_CFG(salt) }, sender: at, emailSender: mail,
  env: { ussdSecret: env("CIVIS_USSD_SECRET"), setupSecret: env("CIVIS_SETUP_SECRET"), cronSecret: env("CIVIS_CRON_SECRET"), allowedOrigin: env("ALLOWED_ORIGIN") },
  waitUntil: (p) => { try { (globalThis as any).EdgeRuntime.waitUntil(p); } catch { p.catch(() => { }); } },
});
Deno.serve(handler);
