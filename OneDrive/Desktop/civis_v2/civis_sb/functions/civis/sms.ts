// Sends the SMS waiting in civis.sms_outbox through Africa's Talking. Never throws: a failed SMS stays in the outbox for another try.
import type { Ctx } from "./types.ts";

export interface SmsSender { send(to: string, message: string): Promise<{ ok: boolean; info: string }> }

export function africasTalking(o: { username: string; apiKey: string; sandbox: boolean; senderId?: string; fetchFn?: typeof fetch }): SmsSender {
  const f = o.fetchFn ?? fetch, host = o.sandbox ? "api.sandbox.africastalking.com" : "api.africastalking.com";
  return {
    async send(to, message) {
      try {
        const body = new URLSearchParams({ username: o.username, to, message });
        if (o.senderId) body.set("from", o.senderId);
        const r = await f(`https://${host}/version1/messaging`, { method: "POST", body, headers: { apiKey: o.apiKey, Accept: "application/json" }, signal: AbortSignal.timeout(8000) });
        const text = await r.text();
        let ok = r.status === 200 || r.status === 201;
        try { const rec = JSON.parse(text)?.SMSMessageData?.Recipients?.[0]; if (rec) ok = ok && [100, 101, 102].includes(Number(rec.statusCode)); else ok = false; } catch { ok = false; }
        return { ok, info: text.slice(0, 300) };
      } catch (e) { return { ok: false, info: String((e as Error).message).slice(0, 300) }; }
    },
  };
}

/** Takes up to `limit` pending messages (several workers never take the same one) and sends them. After 5 failed tries a message is marked failed. */
export async function flushSms(ctx: Ctx, sender: SmsSender | null, limit = 25): Promise<{ sent: number; failed: number; pending: number }> {
  let sent = 0, failed = 0;
  if (sender) {
    const rows = await ctx.db.tx((t) => t.q<any>(
      `update civis.sms_outbox set attempts = attempts + 1, retry_at = now() + interval '2 minutes' where id in
         (select id from civis.sms_outbox where status='pending' and attempts < 5 and retry_at <= now() order by id limit $1 for update skip locked)
       returning id, to_phone, message, attempts`, [limit]));
    for (const m of rows) {
      const r = await sender.send(m.to_phone, m.message);
      await ctx.db.q("update civis.sms_outbox set status=$2, provider_response=$3, sent_at = case when $2='sent' then now() else null end where id=$1",
        [m.id, r.ok ? "sent" : (m.attempts >= 5 ? "failed" : "pending"), r.info]);
      r.ok ? sent++ : failed++;
    }
  }
  const p = (await ctx.db.q<any>("select count(*)::int n from civis.sms_outbox where status='pending' and attempts < 5"))[0].n;
  return { sent, failed, pending: p };
}
