// Email notices for institutions, through Resend (resend.com). Same idea as SMS: written to civis.email_outbox first, sent afterwards.
// Optional: with no RESEND_API_KEY nothing is sent and the messages simply wait in the outbox.
import type { Ctx } from "./types.ts";

export interface EmailSender { send(to: string, subject: string, body: string): Promise<{ ok: boolean; info: string }> }

export function resend(o: { apiKey: string; from: string; fetchFn?: typeof fetch }): EmailSender {
  const f = o.fetchFn ?? fetch;
  return {
    async send(to, subject, body) {
      try {
        const r = await f("https://api.resend.com/emails", { method: "POST", headers: { authorization: "Bearer " + o.apiKey, "content-type": "application/json" },
          body: JSON.stringify({ from: o.from, to: [to], subject, text: body }), signal: AbortSignal.timeout(8000) });
        const text = await r.text(); return { ok: r.status === 200 || r.status === 201, info: text.slice(0, 300) };
      } catch (e) { return { ok: false, info: String((e as Error).message).slice(0, 300) }; }
    },
  };
}

/** Same lease idea as SMS: a worker pushes retry_at 2 minutes ahead when it takes a message, so two workers never send the same email. */
export async function flushEmail(ctx: Ctx, sender: EmailSender | null, limit = 25): Promise<{ sent: number; failed: number; pending: number }> {
  let sent = 0, failed = 0;
  if (sender) {
    const rows = await ctx.db.tx((t) => t.q<any>(
      `update civis.email_outbox set attempts = attempts + 1, retry_at = now() + interval '2 minutes' where id in
         (select id from civis.email_outbox where status='pending' and attempts < 5 and retry_at <= now() order by id limit $1 for update skip locked)
       returning id, to_email, subject, body, attempts`, [limit]));
    for (const m of rows) {
      const r = await sender.send(m.to_email, m.subject, m.body);
      await ctx.db.q("update civis.email_outbox set status=$2, provider_response=$3, sent_at = case when $2='sent' then now() else null end where id=$1",
        [m.id, r.ok ? "sent" : (m.attempts >= 5 ? "failed" : "pending"), r.info]);
      r.ok ? sent++ : failed++;
    }
  }
  const p = (await ctx.db.q<any>("select count(*)::int n from civis.email_outbox where status='pending' and attempts < 5"))[0].n;
  return { sent, failed, pending: p };
}
