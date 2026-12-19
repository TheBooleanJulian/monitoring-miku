-- monitoring-miku (MonitoringMiku on Cloudflare Workers): persisted fleet-health incident state,
-- one row per monitored bot. down_since/last_alerted are null while the bot is healthy.
-- App role: monitoring_miku_app (password via scripts/provision.mjs monitoring_miku).
-- The database repo keeps the original: thebooleanjulian-db supabase/migrations/20261219140000_monitoring_miku.sql.
-- Change both together.

create schema if not exists monitoring_miku;

create table if not exists monitoring_miku.incidents (
  bot_key      text primary key,
  down_since   timestamptz,
  last_alerted timestamptz,
  last_status  text
);

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'monitoring_miku_app') then
    create role monitoring_miku_app nologin;
  end if;
end $$;

revoke all on schema monitoring_miku from public;
grant usage on schema monitoring_miku to monitoring_miku_app;
grant select, insert, update, delete on all tables in schema monitoring_miku to monitoring_miku_app;
alter default privileges in schema monitoring_miku grant select, insert, update, delete on tables to monitoring_miku_app;
