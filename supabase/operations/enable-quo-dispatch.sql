-- Run ONLY after configuring the matching server-only worker credential,
-- approved sender, signed webhook and a verified pilot recipient. Installing
-- this schedule does not change the pilot or live switches.
begin;
create extension if not exists pg_net;
create extension if not exists pg_cron;
do $$ begin
  if not exists(select from vault.decrypted_secrets where name='gatehouse_sms_worker' and length(decrypted_secret)>0) then
    raise exception 'Configure matching worker credentials in Vault and Vercel first';
  end if;
end $$;

create or replace function public.gh_quo_wake_worker() returns void language plpgsql security definer set search_path='' as $$
declare credential text; origin text; cfg public.gh_quo_settings;
begin
  select * into strict cfg from public.gh_quo_settings;
  if not cfg.live_enabled and not cfg.test_enabled then return; end if;
  if cfg.live_enabled and cfg.test_enabled then raise exception 'Select one dispatch lane per database'; end if;
  if cfg.test_enabled then
    -- An isolated pilot must call its own branded preview (and its own DB).
    select decrypted_secret into strict origin from vault.decrypted_secrets where name='gatehouse_quo_pilot_origin';
    if origin !~ '^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?\.gatehousehomecleaning\.com$'
       or origin='https://www.gatehousehomecleaning.com' then raise exception 'Invalid branded pilot origin'; end if;
  else origin := 'https://www.gatehousehomecleaning.com'; end if;
  select decrypted_secret into strict credential from vault.decrypted_secrets where name='gatehouse_sms_worker';
  perform net.http_get(url:=origin||'/api/visit?sms=1',
    headers:=jsonb_build_object('Authorization','Bearer '||credential),timeout_milliseconds:=45000);
end $$;
revoke all on function public.gh_quo_wake_worker() from public,anon,authenticated,service_role;
-- Reuse the legacy *named* schedule rather than creating a second one.
-- No immediate wake triggers are required; business requests never wait for Quo.
do $$ begin
  if to_regclass('public.gh_sms_jobs') is not null then execute 'drop trigger if exists gh_sms_wake on public.gh_sms_jobs'; end if;
end $$;
select cron.schedule('gatehouse-sms-dispatch','* * * * *','select public.gh_quo_wake_worker()');
commit;
