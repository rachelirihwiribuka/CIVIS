# CIVIS - national incident reporting (Rwanda): setup guide

Citizens dial one USSD code -> report goes to the responsible institution (SMS + dashboard) -> the citizen gets SMS updates.
Stack: Supabase (database + Edge Function) - Vercel (dashboard) - GitHub - Africa's Talking (USSD + SMS).

IMPORTANT
* Never put the Supabase `service_role` / secret key anywhere. This project does not need it. The function reaches the database through the built-in `SUPABASE_DB_URL`.
* The dashboard contains NO keys, only the function address in `web/config.js`.
* Test first with the Africa's Talking SANDBOX and TEST phone numbers. Do not send real SMS until you have switched to live on purpose.

## 1. Create the Supabase project
1. supabase.com -> New project (pick the region closest to Rwanda). Save the database password.
2. SQL Editor -> New query -> paste ALL of `sql/001_schema.sql` -> Run. Then paste ALL of `sql/002_seed.sql` -> Run.
   Then paste ALL of `sql/003_email.sql` -> Run (email notices table; safe to run again).
   (Creates the `civis` schema, all 30 districts, Kigali sectors, incident types, default institutions and routing rules.)
3. Authentication stays unused. The `civis` schema is not exposed through the public API (leave "Exposed schemas" alone).

## 2. Secrets (Git Bash)
Make four long random values (run 4 times, keep them in a safe place):
    openssl rand -hex 24
Then, with your project reference (Project Settings -> General -> Reference ID):
    npx supabase login
    npx supabase link --project-ref YOUR_REF
    npx supabase secrets set CIVIS_PRIVACY_SALT=... CIVIS_USSD_SECRET=... CIVIS_SETUP_SECRET=... CIVIS_CRON_SECRET=...
    npx supabase secrets set ALLOWED_ORIGIN=https://YOUR-DASHBOARD.vercel.app
    npx supabase secrets set AT_USERNAME=sandbox AT_API_KEY=YOUR_AT_KEY AT_SANDBOX=1 AT_SENDER_ID=
* CIVIS_PRIVACY_SALT: never change it later (it protects the verifier phone hashes).
* Use your Africa's Talking API key only here (as a secret), never in a file or in GitHub.
* For live: AT_USERNAME=your real app username, AT_SANDBOX=0, and AT_SENDER_ID only if Africa's Talking approved one for you.

## 3. Deploy the function (from this folder)
The deploy tool reads `supabase/functions/civis/` : keep the function files there (`functions/civis/` is the copy used by the tests; copy it over before each deploy: `rm -rf supabase/functions/civis && cp -r functions/civis supabase/functions/civis`).
    npx supabase functions deploy civis --no-verify-jwt
Check:  https://YOUR_REF.supabase.co/functions/v1/civis/health   ->  {"ok":true}

## 4. Dashboard on Vercel
1. Edit `web/config.js`: put `https://YOUR_REF.supabase.co/functions/v1/civis`.
2. Push this folder to a new GitHub repository (the `.gitignore` is included). Vercel -> Add New Project -> import it. Framework: Other. The included `vercel.json` publishes the `web` folder.
3. Put the Vercel address in `ALLOWED_ORIGIN` (step 2) and run that `secrets set` line again.
4. Open the dashboard -> "First time? Create the administrator" -> enter CIVIS_SETUP_SECRET, a username and a strong password (10+). This works only once.
5. Sign in, choose a new password when asked.

## 4b. Optional: email notices (no SMS needed)
Create a free account at resend.com, make an API key, then:
    npx supabase secrets set RESEND_API_KEY=... EMAIL_FROM="CIVIS <alerts@yourdomain>"
Note: Resend only sends from a domain you have verified with them (their test sender reaches only your own address). Without these two secrets, emails simply wait in the SMS tab list.
Enter each institution's email in Institutions > Edit. HIGH urgency reports, re-routes and escalations send an email.

## 5. Institutions
The seed creates the main institutions (MINEMA, Police, SAMU, RTDA, Fire brigade, City of Kigali, 30 districts ...) WITHOUT phone numbers.
Administrator -> Institutions: give each a login (username + temporary password; they must change it) and enter the real phone number that is watched 24/7.
Until a phone is entered, that institution gets dashboard notifications only, no SMS.
Routing tab: who handles which incident type, per district or everywhere. Incident types tab: add or switch off types. Settings: emergency numbers shown to citizens.

## 6. Timer (SMS retries + automatic escalation)
Dashboard of Supabase -> Database -> Extensions: enable `pg_cron` and `pg_net`. SQL Editor:
    select cron.schedule('civis-tick', '*/2 * * * *', $$
      select net.http_post(url := 'https://YOUR_REF.supabase.co/functions/v1/civis/cron/tick',
                           headers := '{"x-cron-secret":"YOUR_CRON_SECRET"}'::jsonb) $$);
A report nobody acknowledged goes to the parent institution (or the CIVIS administrator): HIGH after 2 h, MEDIUM 24 h, LOW 72 h.

## 7. Africa's Talking
1. Sandbox: create a USSD channel (a sandbox service code) and set its callback URL to
       https://YOUR_REF.supabase.co/functions/v1/civis/ussd/YOUR_CIVIS_USSD_SECRET
   The address contains the secret: treat it like a password.
2. Try it in the AT simulator, or with `web/sim.html` (paste the same address, use a TEST number).
3. Live: apply to Africa's Talking for a Rwanda USSD code (the telcos approve it; this takes time and may cost money). Then switch AT_SANDBOX to 0 and set the live callback URL.

## What was and was not tested (honest)
Tested with automated tests on a real PostgreSQL 16 (41 tests): routing, urgency, duplicate grouping, rate limits, USSD flows in 3 languages, sign-in lockout, sessions, rights, validation, CSV, SMS queue, escalation, concurrency (parallel reports/votes/SMS senders), and the dashboard in a real browser (Playwright, phone width too).
NOT tested: the live Supabase platform / Deno runtime, real Africa's Talking (sandbox or live), real SMS, the Supabase pooler. Expect small first-deploy fixes; send me any error text.
Kinyarwanda and French texts must be reviewed by a native speaker before launch. Sector lists exist only for Kigali; for other districts citizens type the sector name (stored as text) until you import official lists.
Not built yet (later phases): grouping into one event with mass SMS alerts to a district, delivery reports, map, hotspot prediction.

## Daily use
Officers: sign in -> Reports (most urgent first) -> open -> Update status (the citizen gets an SMS) or Re-route with a reason. "Download CSV" exports what they can see.
