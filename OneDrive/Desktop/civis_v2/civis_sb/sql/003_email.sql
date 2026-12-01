-- Email notices for institutions (optional). Safe to run more than once. Run it AFTER 001 and 002.
create table if not exists civis.email_outbox (
  id serial primary key, to_email text not null, subject text not null, body text not null,
  status text not null default 'pending' check (status in ('pending','sent','failed')), attempts int not null default 0,
  provider_response text, report_id int references civis.reports(id), created_at timestamptz not null default now(), sent_at timestamptz,
  retry_at timestamptz not null default now());
create index if not exists ix_email_pending on civis.email_outbox (status, id) where status = 'pending';
alter table civis.email_outbox enable row level security;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then revoke all on civis.email_outbox from anon; revoke all on sequence civis.email_outbox_id_seq from anon; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then revoke all on civis.email_outbox from authenticated; revoke all on sequence civis.email_outbox_id_seq from authenticated; end if;
end $$;
