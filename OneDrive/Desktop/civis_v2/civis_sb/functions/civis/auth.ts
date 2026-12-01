// Passwords, sign-in, sessions. Sessions live in the database (not in memory), expire, and are cut when the password changes.
import { randomBytes, pbkdf2, createHash, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Buffer } from "node:buffer";   // Deno has no global Buffer (Node and Bun do)
import type { Ctx } from "./types.ts";
import { Invalid } from "./types.ts";

const pb = promisify(pbkdf2);
export const ITER = 310_000;               // slow on purpose; kept inside what an Edge Function can afford per sign-in
const SESSION_HOURS = 12, MAX_FAIL_USER = 5, MAX_FAIL_IP = 30, WINDOW = "15 minutes";
export const USERNAME_RE = /^[a-z0-9_.-]{3,30}$/;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export async function hashPassword(pw: string): Promise<{ hash: string; salt: string }> {
  const salt = randomBytes(16).toString("hex"), h = (await pb(pw, Buffer.from(salt, "hex"), ITER, 32, "sha256")).toString("hex");
  return { hash: `pbkdf2$${ITER}$${salt}$${h}`, salt };
}
export async function checkPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, it, salt, h] = String(stored).split("$"); if (alg !== "pbkdf2" || !h) return false;
  const got = await pb(pw, Buffer.from(salt, "hex"), Number(it), 32, "sha256"), want = Buffer.from(h, "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}
export function checkNewPassword(pw: string) {
  if (typeof pw !== "string" || pw.length < 10) throw new Invalid("Password must be at least 10 characters");
  if (/^(.)\1+$/.test(pw) || /^(password|12345|qwerty|civis)/i.test(pw)) throw new Invalid("That password is too easy to guess");
}
const DUMMY = "pbkdf2$" + ITER + "$00000000000000000000000000000000$" + "00".repeat(32);

export interface User { id: number; username: string; role: "super_admin" | "officer"; institution_id: number | null; must_change: boolean }

export async function login(ctx: Ctx, ident: string, password: string, ip: string): Promise<{ token: string; user: User } | { error: string; status: number }> {
  ident = String(ident || "").trim().toLowerCase(); password = String(password || "");
  const kU = "u:" + ident.slice(0, 60), kI = "ip:" + String(ip || "?").slice(0, 60);
  const fails = async (k: string) => (await ctx.db.q<any>(`select count(*)::int n from civis.login_attempts where k=$1 and at > now() - interval '${WINDOW}'`, [k]))[0].n;
  if ((await fails(kU)) >= MAX_FAIL_USER || (await fails(kI)) >= MAX_FAIL_IP) return { error: "Too many wrong attempts. Wait 15 minutes and try again.", status: 429 };
  const rows = await ctx.db.q<any>(
    `select u.* from civis.users u left join civis.institutions i on i.id=u.institution_id
     where not u.disabled and (lower(u.username)=$1 or lower(i.code)=$1)`, [ident]);
  let u: any = null;
  for (const r of rows) if (await checkPassword(password, r.pw_hash)) { u = r; break; }
  if (!rows.length) await checkPassword(password, DUMMY);   // same time whether or not the name exists
  if (!u) { await ctx.db.q("insert into civis.login_attempts(k) values ($1),($2)", [kU, kI]); return { error: "Wrong username or password", status: 401 }; }
  await ctx.db.q("delete from civis.login_attempts where k=$1", [kU]);
  const token = randomBytes(32).toString("hex");
  await ctx.db.q(`insert into civis.sessions(token_hash,user_id,expires_at) values ($1,$2, now() + make_interval(hours => ${SESSION_HOURS}))`, [sha(token), u.id]);
  await ctx.db.q("update civis.users set last_login=now() where id=$1", [u.id]);
  return { token, user: { id: u.id, username: u.username, role: u.role, institution_id: u.institution_id, must_change: u.must_change } };
}
export async function userOfToken(ctx: Ctx, token: string): Promise<User | null> {
  if (!token || token.length < 32) return null;
  const r = (await ctx.db.q<any>(
    `select u.id, u.username, u.role, u.institution_id, u.must_change from civis.sessions s join civis.users u on u.id=s.user_id
     where s.token_hash=$1 and s.expires_at > now() and not u.disabled`, [sha(token)]))[0];
  return r ?? null;
}
export const logout = (ctx: Ctx, token: string) => ctx.db.q("delete from civis.sessions where token_hash=$1", [sha(token)]);

export async function createUser(ctx: Ctx, username: string, password: string, institutionId: number | null, role: "super_admin" | "officer" = "officer") {
  username = String(username || "").trim().toLowerCase();
  if (!USERNAME_RE.test(username)) throw new Invalid("Username: 3-30 characters, letters, numbers, . _ -");
  checkNewPassword(password);
  if ((await ctx.db.q("select 1 from civis.users where lower(username)=$1", [username])).length) throw new Invalid("That username is already taken");
  const { hash, salt } = await hashPassword(password);
  return (await ctx.db.q<any>("insert into civis.users(username,pw_hash,salt,institution_id,role,must_change) values ($1,$2,$3,$4,$5,true) returning id", [username, hash, salt, institutionId, role]))[0].id as number;
}
export async function changePassword(ctx: Ctx, userId: number, oldPw: string, newPw: string, keepToken: string) {
  const u = (await ctx.db.q<any>("select * from civis.users where id=$1", [userId]))[0];
  if (!u || !(await checkPassword(oldPw || "", u.pw_hash))) throw new Invalid("Current password is wrong");
  checkNewPassword(newPw); if (newPw === oldPw) throw new Invalid("Choose a different password");
  const { hash, salt } = await hashPassword(newPw);
  await ctx.db.q("update civis.users set pw_hash=$2, salt=$3, must_change=false where id=$1", [userId, hash, salt]);
  await ctx.db.q("delete from civis.sessions where user_id=$1 and token_hash<>$2", [userId, sha(keepToken)]);   // every other device is signed out
}
export async function resetPassword(ctx: Ctx, userId: number, newPw: string) {
  checkNewPassword(newPw); const { hash, salt } = await hashPassword(newPw);
  const n = await ctx.db.q("update civis.users set pw_hash=$2, salt=$3, must_change=true where id=$1 returning id", [userId, hash, salt]);
  if (!n.length) throw new Invalid("User not found");
  await ctx.db.q("delete from civis.sessions where user_id=$1", [userId]);
}
