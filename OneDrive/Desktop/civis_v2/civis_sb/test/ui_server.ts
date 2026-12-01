import { freshCtx, P } from "./harness.ts";
import { makeHandler } from "../functions/civis/handler.ts";
import { createReport } from "../functions/civis/core.ts";
const { ctx } = await freshCtx("ui"); const pending: Promise<any>[] = [];
const H = makeHandler({ ctx, sender: { send: async () => ({ ok: true, info: "" }) }, env: { ussdSecret: "uu", setupSecret: "ss", cronSecret: "cc", allowedOrigin: "*" }, waitUntil: (p) => pending.push(p) });
const d = (await ctx.db.q<any>("select id from civis.districts where name='Gasabo'"))[0].id, s = (await ctx.db.q<any>("select id from civis.sectors where district_id=$1 order by id limit 1", [d]))[0].id;
await createReport(ctx, { phone: P(1), lang: "en", typeCode: "flood", districtId: d, sectorId: s, severity: "danger", injuries: "yes", cell: "<img src=x onerror=alert(1)>" });
await createReport(ctx, { phone: P(2), lang: "en", typeCode: "storm", districtId: d, sectorId: s, severity: "minor", injuries: "no", landmark: "Market" });
Bun.serve({ port: 8150, async fetch(req) {
  const u = new URL(req.url);
  if (u.pathname.startsWith("/civis")) return H(req);
  if (u.pathname === "/config.js") return new Response('window.CIVIS_API="http://localhost:8150/civis";', { headers: { "content-type": "text/javascript" } });
  const f = Bun.file("web" + (u.pathname === "/" ? "/index.html" : u.pathname)); return (await f.exists()) ? new Response(f) : new Response("nf", { status: 404 });
} });
console.log("ready");
