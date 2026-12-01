-- CIVIS v2: national incident reporting (USSD + SMS + officer dashboard). One shared system for Rwanda.
-- Everything lives in schema "civis" (not exposed through Supabase's public REST API). Safe to run more than once.
create schema if not exists civis;

create table if not exists civis.institutions (
  id serial primary key, code text not null unique, name text not null unique,
  type text not null check (type in ('national','province','city','district','sector')),
  phone text not null default '', email text not null default '',
  parent_id int references civis.institutions(id), active boolean not null default true);

create table if not exists civis.provinces (id serial primary key, name text not null unique);
create table if not exists civis.districts (id serial primary key, province_id int not null references civis.provinces(id), name text not null unique);
create table if not exists civis.sectors (id serial primary key, district_id int not null references civis.districts(id), name text not null, unique (district_id, name));

create table if not exists civis.incident_types (
  code text primary key, label_en text not null, label_rw text not null, label_fr text not null,
  base_score int not null check (base_score between 0 and 100),
  dup_hours int not null default 12 check (dup_hours between 1 and 168),   -- same type + same place within this many hours = the same incident
  active boolean not null default true, sort int not null default 100);

create table if not exists civis.routing_rules (
  id serial primary key, type_code text not null references civis.incident_types(code),
  district_id int references civis.districts(id),
  institution_id int not null references civis.institutions(id),
  role text not null default 'primary' check (role in ('primary','secondary')), priority int not null default 1);

create table if not exists civis.users (
  id serial primary key, username text not null, pw_hash text not null, salt text not null,
  institution_id int references civis.institutions(id),
  role text not null default 'officer' check (role in ('super_admin','officer')),
  must_change boolean not null default true, last_login timestamptz, disabled boolean not null default false);
create unique index if not exists ux_users_username on civis.users (lower(username));

create table if not exists civis.sessions (
  token_hash text primary key, user_id int not null references civis.users(id) on delete cascade,
  created_at timestamptz not null default now(), expires_at timestamptz not null);
create index if not exists ix_sessions_user on civis.sessions (user_id);

create table if not exists civis.login_attempts (id serial primary key, k text not null, at timestamptz not null default now());
create index if not exists ix_login_attempts on civis.login_attempts (k, at);

create table if not exists civis.reports (
  id serial primary key, ref text unique, phone text not null, lang text not null default 'en',
  type_code text not null references civis.incident_types(code),
  district_id int not null references civis.districts(id), sector_id int not null references civis.sectors(id),
  severity text not null check (severity in ('danger','serious','minor')),
  injuries text not null default 'unsure' check (injuries in ('yes','no','unsure')),
  cell text, sector_text text, landmark text, loc_key text,
  urgency_score int not null default 0, urgency_level text not null default 'LOW' check (urgency_level in ('HIGH','MEDIUM','LOW')),
  status text not null default 'RECEIVED' check (status in ('RECEIVED','ASSIGNED','IN_PROGRESS','RESOLVED')),
  cluster_id int references civis.reports(id), institution_id int references civis.institutions(id),
  escalated boolean not null default false,
  created_at timestamptz not null default now(), assigned_at timestamptz, resolved_at timestamptz);
create index if not exists ix_reports_cluster on civis.reports (cluster_id);
create index if not exists ix_reports_phone on civis.reports (phone, created_at);
create index if not exists ix_reports_open on civis.reports (sector_id, type_code) where cluster_id is null and status <> 'RESOLVED';
create index if not exists ix_reports_status on civis.reports (status, urgency_level, assigned_at) where cluster_id is null;

create table if not exists civis.assignments (
  report_id int not null references civis.reports(id), institution_id int not null references civis.institutions(id),
  role text not null check (role in ('primary','secondary','escalated')), primary key (report_id, institution_id));
create index if not exists ix_assign_inst on civis.assignments (institution_id);

create table if not exists civis.report_history (
  id serial primary key, report_id int not null references civis.reports(id), status text, note text, actor text,
  at timestamptz not null default now());
create index if not exists ix_history_report on civis.report_history (report_id);

-- Every SMS is first written here (status pending) inside the same transaction as the report, then sent after the citizen has their answer.
create table if not exists civis.sms_outbox (
  id serial primary key, to_phone text not null, kind text not null default 'info', message text not null,
  status text not null default 'pending' check (status in ('pending','sent','failed')), attempts int not null default 0,
  provider_response text, report_id int references civis.reports(id), created_at timestamptz not null default now(), sent_at timestamptz,
  retry_at timestamptz not null default now());   -- a sender "leases" a message by pushing this 2 minutes ahead, so two senders never send the same SMS
create index if not exists ix_sms_pending on civis.sms_outbox (status, id) where status = 'pending';

create table if not exists civis.report_verifications (
  id serial primary key, report_id int not null references civis.reports(id), phone_hash text not null,
  vote text not null check (vote in ('confirm','dispute')), created_at timestamptz not null default now(),
  unique (report_id, phone_hash));
create index if not exists ix_verif_phone on civis.report_verifications (phone_hash, created_at);

create table if not exists civis.ussd_sessions (session_id text primary key, gated boolean not null, created_at timestamptz not null default now());
create table if not exists civis.settings (k text primary key, v text not null);

-- one queryable table of the problems of every institution
create or replace view civis.v_institution_problems as
  select i.id as institution_id, i.code as institution_code, i.name as institution, a.role as assignment_role,
         r.id as report_id, r.ref, r.type_code, r.urgency_level, r.urgency_score, r.status,
         d.name as district, s.name as sector, r.cell, r.landmark, r.created_at, r.resolved_at
  from civis.assignments a join civis.institutions i on i.id = a.institution_id join civis.reports r on r.id = a.report_id
  join civis.districts d on d.id = r.district_id join civis.sectors s on s.id = r.sector_id where r.cluster_id is null;

-- Nothing here is reachable through Supabase's public REST/GraphQL API: only the Edge Function (direct database connection) uses it.
do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'civis' loop
    execute format('alter table civis.%I enable row level security', t);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on schema civis from anon; revoke all on all tables in schema civis from anon; revoke all on all sequences in schema civis from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on schema civis from authenticated; revoke all on all tables in schema civis from authenticated; revoke all on all sequences in schema civis from authenticated;
  end if;
end $$;
