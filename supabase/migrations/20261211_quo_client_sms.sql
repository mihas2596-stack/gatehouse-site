-- Customer-only Quo outbox. Installing this migration does not start delivery.
-- New, explicitly enabled opt-ins only. Existing collect_only and Twilio grants
-- are never imported. Business transactions do not call the SMS worker.
begin;

create table public.gh_quo_settings (
  singleton boolean primary key default true check (singleton),
  live_enabled boolean not null default false,
  test_enabled boolean not null default false,
  test_phone text check (test_phone ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'),
  live_since timestamptz not null default now(),
  test_since timestamptz not null default now(),
  check (not test_enabled or test_phone is not null)
);
insert into public.gh_quo_settings default values;
create function public.gh_quo_switch() returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
  if new.live_enabled and not old.live_enabled then new.live_since := clock_timestamp(); end if;
  if new.test_enabled and (not old.test_enabled or new.test_phone is distinct from old.test_phone) then new.test_since := clock_timestamp(); end if;
  return new;
end $$;
create trigger gh_quo_switch before update on public.gh_quo_settings for each row execute function public.gh_quo_switch();

create table public.gh_quo_jobs (
  id uuid primary key default gen_random_uuid(),
  visit_id uuid not null references public.gh_visits on delete cascade,
  kind text not null check (kind in ('confirmed','changed','reminder','cancelled','report','payment_issue')),
  source_event bigint not null, phone text not null, snapshot jsonb not null,
  due_at timestamptz not null, expires_at timestamptz not null,
  state text not null default 'pending' check (state in ('pending','sending','accepted','delivered','undelivered','failed','unknown','obsolete','suppressed','expired')),
  attempts int not null default 0, provider_id text unique, error_code text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique(visit_id,kind,source_event)
);
create index gh_quo_due on public.gh_quo_jobs(due_at,id) where state='pending';
create table public.gh_quo_seen (source_event bigint primary key references public.gh_events on delete cascade);
create table public.gh_quo_links (
  visit_id uuid primary key references public.gh_visits on delete cascade,
  token text not null unique default replace(gen_random_uuid()::text,'-',''),
  phone text not null, email text not null, expires_at timestamptz not null
);
create table public.gh_quo_blocks (
  phone text primary key, blocked boolean not null, changed_at timestamptz not null, last_stop timestamptz
);
create table public.gh_quo_keywords (provider_id text primary key, received_at timestamptz not null default now());
create table public.gh_quo_receipts (
  provider_id text primary key, status text not null, received_at timestamptz not null default now()
);
create index gh_quo_journal_events on public.gh_events(created_at,id)
  where event in ('visit_confirmed','cleaner_assigned','visit_cancelled','report_sent','payment_failed','payment_requires_action');
-- Some installations never enabled the legacy sender. Where its suppression
-- list exists, continue honoring it without installing the Twilio integration.
create function public.gh_quo_legacy_blocked(p_phone text) returns boolean language plpgsql stable set search_path=public,pg_temp as $$
declare result boolean;
begin
  if to_regclass('public.gh_sms_blocks') is null then return false; end if;
  execute 'select exists(select from public.gh_sms_blocks where phone=$1 and blocked)' into result using p_phone;
  return result;
end $$;
create function public.gh_quo_phone(p_visit uuid) returns text language sql stable set search_path=public,pg_temp as $$
  with contact as (
    select actor, detail, created_at, regexp_replace(detail->>'phone','[^0-9]','','g') digits
    from gh_events where visit_id=p_visit and event='client_contact' order by created_at desc,id desc limit 1
  ), consent as (
    select case when digits ~ '^1?[2-9][0-9]{2}[2-9][0-9]{6}$' then '+1'||right(digits,10) end phone, created_at
    from contact where actor='client' and detail->'sms_consent' @> '{"granted":true,"mode":"quo","source":"/quote"}'
      and length(detail#>>'{sms_consent,version}')>0 and length(detail#>>'{sms_consent,text}')>0
  )
  select c.phone from consent c where c.phone is not null
    and not exists(select from gh_quo_blocks b where b.phone=c.phone and (b.blocked or b.last_stop>=c.created_at))
    and not gh_quo_legacy_blocked(c.phone)
$$;

-- The latest agreement must match the actual visit; a proposal offering other
-- days, cancellation, missing cleaner or a completed visit invalidates it.
create function public.gh_quo_schedule(v gh_visits) returns jsonb language sql stable set search_path=public,pg_temp as $$
  with last_decision as (
    select * from gh_events where visit_id=v.id and (event in ('visit_confirmed','visit_cancelled')
      or (event='date_proposed' and jsonb_typeof(detail->'alt_dates')='string'))
    order by created_at desc,id desc limit 1
  )
  select jsonb_build_object('date',v.visit_date,'window',v."window",'cleaner',v.cleaner_id,
    'start',(v.visit_date+d.arrival) at time zone 'America/New_York')
  from last_decision e cross join lateral (
    select case when e.detail->>'arrival_start' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      then (e.detail->>'arrival_start')::time end arrival
  ) d where e.event='visit_confirmed' and e.detail->>'date'=v.visit_date::text
    and e.detail->>'window'=v."window" and d.arrival is not null and v.status='confirmed'
    and v.cleaner_id is not null and nullif(btrim(v.cleaner_name),'') is not null and v.report_sent_at is null
    and not exists(select from gh_cleaners c where c.id=v.cleaner_id and not c.active)
$$;

create function public.gh_quo_payment_event(v gh_visits) returns bigint language sql stable set search_path=public,pg_temp as $$
  select case when event in ('payment_failed','payment_requires_action') then id end
  from gh_events where (visit_id=v.id or (visit_id is null and booking_id=v.booking_id))
    and event in ('payment_failed','payment_requires_action','payment_unknown','payment_unconfirmed','payment_succeeded',
    'payment_create_unknown','payment_refunded','charge_refunded','report_approved','report_sent','issue_opened')
  order by created_at desc,id desc limit 1
$$;

create function public.gh_quo_report(v gh_visits) returns bigint language sql stable set search_path=public,pg_temp as $$
  select e.id from gh_events e where e.id=(select id from gh_events where visit_id=v.id and event='report_sent'
    order by created_at desc,id desc limit 1)
    and e.detail->'email_sent'='true'::jsonb and e.created_at>=v.report_sent_at and
    not exists(select from gh_events r where r.visit_id=v.id and r.event='report_returned' and (r.created_at,r.id)>(e.created_at,e.id)) and
    (e.detail->>'report_sent_at'=to_char(v.report_sent_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      or e.detail->>'report_sent_at'=(to_jsonb(v.report_sent_at)#>>'{}')
      or (e.detail->>'report_sent_at' is null and e.created_at>=v.report_sent_at and e.created_at < v.report_sent_at + interval '24 hours'))
    and v.status='report_sent' and v.report_status='sent' and v.report_sent_at is not null and
      v.report_email_id is not null and not v.report_bounced and not v.issue_open and not v.charge_waived and v.paid_at is null
    and not exists (select from jsonb_array_elements_text(case when jsonb_typeof(e.detail->'photo_ids')='array'
        then e.detail->'photo_ids' else '[]'::jsonb end) p(id)
      where not exists(select from gh_photos ph where ph.visit_id=v.id and ph.id::text=p.id and ph.kind='after'))
  order by e.created_at desc,e.id desc limit 1
$$;

create function public.gh_quo_queue(v gh_visits, p_event gh_events) returns void language plpgsql set search_path=public,pg_temp as $$
declare n text := gh_quo_phone(v.id); snap jsonb; prev gh_quo_jobs; kind_name text; arrival timestamptz; original timestamptz;
begin
  if n is null or nullif(btrim(v.client_email),'') is null or
    exists(select from gh_visits other where other.booking_id=v.booking_id and other.id<>v.id) then return; end if;
  if p_event.event in ('visit_confirmed','cleaner_assigned') then
    snap := gh_quo_schedule(v);
    if snap is null then return; end if;
    arrival := (snap->>'start')::timestamptz;
    if arrival<=now() then return; end if;
    select * into prev from gh_quo_jobs where visit_id=v.id and kind in ('changed','confirmed') order by source_event desc limit 1;
    if prev.snapshot=snap then return; end if;
    -- A new schedule replaces an unclaimed old text, even if date, time and
    -- assignee all changed in the same owner operation.
    update gh_quo_jobs set state='obsolete',updated_at=now() where visit_id=v.id and state='pending'
      and kind in ('confirmed','changed','reminder');
    kind_name := case when exists(select from gh_quo_jobs where visit_id=v.id and kind in ('confirmed','changed')
      and state in ('sending','accepted','unknown','delivered')) then 'changed' else 'confirmed' end;
    insert into gh_quo_jobs(visit_id,kind,source_event,phone,snapshot,due_at,expires_at)
      values(v.id,kind_name,p_event.id,n,snap,now(),arrival) on conflict do nothing;
    select created_at into original from gh_events where visit_id=v.id and event='visit_confirmed'
      and detail->>'date'=v.visit_date::text and detail->>'window'=v."window"
      and id>coalesce((select max(id) from gh_events where visit_id=v.id and (event='visit_cancelled'
        or (event='date_proposed' and jsonb_typeof(detail->'alt_dates')='string')
        or (event='visit_confirmed' and (detail->>'date',detail->>'window') is distinct from (v.visit_date::text,v."window")))),0)
      order by id limit 1;
    if greatest(original, case when prev.id is null then (select max(created_at) from gh_events where visit_id=v.id
        and event='cleaner_assigned' and detail->>'cleaner_id'=v.cleaner_id::text) else original end)
      <=arrival-interval '24 hours' and not exists(select from gh_quo_jobs where visit_id=v.id and kind='reminder'
      and snapshot->>'start'=snap->>'start' and state in ('sending','accepted','unknown','delivered','undelivered')) then
      insert into gh_quo_jobs(visit_id,kind,source_event,phone,snapshot,due_at,expires_at)
      values(v.id,'reminder',p_event.id,n,snap,arrival-interval '24 hours',
        least(arrival-interval '20 hours',v.visit_date::timestamp at time zone 'America/New_York')) on conflict do nothing;
    end if;
  elsif p_event.event='visit_cancelled' and v.status='cancelled' then
    if exists(select from gh_quo_jobs where visit_id=v.id and kind='cancelled') then return; end if;
    insert into gh_quo_jobs(visit_id,kind,source_event,phone,snapshot,due_at,expires_at)
    values(v.id,'cancelled',p_event.id,n,'{}',now(),p_event.created_at+interval '24 hours') on conflict do nothing;
  elsif p_event.event='report_sent' and gh_quo_report(v)=p_event.id then
    snap := jsonb_build_object('report_at',v.report_sent_at);
    if exists(select from gh_quo_jobs where visit_id=v.id and kind='report' and snapshot=snap) then return; end if;
    insert into gh_quo_jobs(visit_id,kind,source_event,phone,snapshot,due_at,expires_at)
    values(v.id,'report',p_event.id,n,snap,now(),v.report_sent_at+interval '24 hours') on conflict do nothing;
  elsif p_event.event in ('payment_failed','payment_requires_action') and gh_quo_payment_event(v)=p_event.id then
    -- One actionable text per publication. A repeated charge attempt, webhook
    -- replay or a second status for the same payment cannot produce another.
    snap := jsonb_build_object('report_at',v.report_sent_at);
    if exists(select from gh_quo_jobs where visit_id=v.id and kind='payment_issue' and snapshot=snap) then return; end if;
    insert into gh_quo_jobs(visit_id,kind,source_event,phone,snapshot,due_at,expires_at)
    values(v.id,'payment_issue',p_event.id,n,snap,now(),p_event.created_at+interval '24 hours') on conflict do nothing;
  end if;
end $$;

-- Materialize the existing committed journal in the worker transaction. There
-- is no network call or notification trigger on a booking/payment write.
create function public.gh_quo_sync(p_test boolean,p_phone text) returns void language plpgsql set search_path=public,pg_temp as $$
declare cfg gh_quo_settings; since_at timestamptz; e gh_events; v gh_visits;
begin
  select * into strict cfg from gh_quo_settings;
  if not (case when p_test then cfg.test_enabled and p_phone=cfg.test_phone else cfg.live_enabled and p_phone is null end) is true then return; end if;
  if not pg_try_advisory_xact_lock(742901,case when p_test then 1 else 0 end) then return; end if;
  since_at := case when p_test then cfg.test_since else cfg.live_since end;
  for e in select a.* from gh_events a where a.created_at>=since_at and
    a.event in ('visit_confirmed','cleaner_assigned','visit_cancelled','report_sent','payment_failed','payment_requires_action')
    and not exists(select from gh_quo_seen s where s.source_event=a.id)
    and exists(select from gh_visits w where w.is_test=p_test and (w.id=a.visit_id or
      (a.visit_id is null and w.booking_id=a.booking_id)) and (not p_test or gh_quo_phone(w.id)=p_phone))
    order by a.id limit 100 loop
    select * into v from gh_visits w where w.id=e.visit_id or (e.visit_id is null and w.booking_id=e.booking_id)
      order by visit_no desc limit 1;
    -- Do not replay an older event on a newly consented number.
    if exists(select from gh_events c where c.visit_id=v.id and c.event='client_contact'
      and (c.created_at,c.id)<=(e.created_at,e.id))
      and not exists(select from gh_events c where c.visit_id=v.id and c.event='client_contact'
      and (c.created_at,c.id)>(e.created_at,e.id)) then perform gh_quo_queue(v,e); end if;
    insert into gh_quo_seen values(e.id) on conflict do nothing;
  end loop;
end $$;

create function public.gh_quo_valid(j gh_quo_jobs,v gh_visits) returns boolean language sql stable set search_path=public,pg_temp as $$
select j.expires_at>now() and j.phone=gh_quo_phone(v.id) and nullif(btrim(v.client_email),'') is not null
  and exists(select from gh_quo_settings s where (v.is_test and s.test_enabled and s.test_phone=j.phone and j.created_at>=s.test_since)
    or (not v.is_test and s.live_enabled and j.created_at>=s.live_since))
  and not exists(select from gh_visits sibling where sibling.booking_id=v.booking_id and sibling.id<>v.id)
  and case when j.kind in ('confirmed','changed','reminder') then gh_quo_schedule(v)=j.snapshot and
    (j.kind<>'reminder' or v.visit_date=(now() at time zone 'America/New_York')::date+1)
    when j.kind='cancelled' then v.status='cancelled'
    when j.kind='report' then gh_quo_report(v) is not null and v.report_sent_at=(j.snapshot->>'report_at')::timestamptz
      and v.payment_intent_id is null and gh_quo_payment_event(v) is null
      and not exists(select from gh_events e where (e.visit_id=v.id or (e.visit_id is null and e.booking_id=v.booking_id))
        and e.created_at>=v.report_sent_at and e.event in ('report_approved','payment_failed','payment_requires_action',
        'payment_unknown','payment_unconfirmed','payment_create_unknown','payment_succeeded','issue_opened'))
    when j.kind='payment_issue' then v.status='report_sent' and v.report_status='sent' and v.report_email_id is not null
      and v.paid_at is null and not v.charge_waived and not v.issue_open and gh_quo_payment_event(v) is not null
      and v.report_sent_at=(j.snapshot->>'report_at')::timestamptz
    else false end
$$;

create function public.gh_quo_delivery_hours(p_at timestamptz) returns boolean language sql stable as $$
  select (p_at at time zone 'America/New_York')::time >= '08:00' and (p_at at time zone 'America/New_York')::time < '20:00'
$$;
create function public.gh_quo_claim(p_test boolean default false,p_phone text default null) returns jsonb language plpgsql set search_path=public,pg_temp as $$
declare j gh_quo_jobs; v gh_visits;
begin
  perform gh_quo_sync(p_test,p_phone);
  delete from gh_quo_receipts where received_at<now()-interval '7 days';
  update gh_quo_jobs set state='unknown',error_code='attempt_timeout',updated_at=now()
    where state='sending' and updated_at<now()-interval '10 minutes';
  update gh_quo_jobs set state='expired',updated_at=now() where state='pending' and expires_at<=now();
  -- All visits are in Georgia. Non-urgent automated texts wait until 8 AM
  -- and stop at 8 PM Atlanta time, including after daylight saving changes.
  if not gh_quo_delivery_hours(now()) then return '{}'; end if;
  for j in select q.* from gh_quo_jobs q join gh_visits w on w.id=q.visit_id
    join gh_quo_settings s on s.singleton where q.state='pending' and q.due_at<=now() and w.is_test=p_test
    and ((p_test and s.test_enabled and p_phone=s.test_phone and q.phone=p_phone) or
      (not p_test and s.live_enabled and p_phone is null))
    order by q.due_at,q.source_event,q.kind limit 50 for update of q skip locked loop
    if not pg_try_advisory_xact_lock(742902,hashtext(j.phone)) then continue; end if;
    select * into strict v from gh_visits where id=j.visit_id;
    if gh_quo_valid(j,v) is not true then
      update gh_quo_jobs set state='obsolete',updated_at=now() where id=j.id;
      continue;
    end if;
    if exists(select from gh_quo_jobs where phone=j.phone and state='sending') then continue; end if;
    -- After an outage, never present the reminder before the confirmation or
    -- change it describes. Let an available confirmation claim first.
    if j.kind='reminder' and exists(select from gh_quo_jobs where visit_id=v.id and snapshot=j.snapshot
      and kind in ('confirmed','changed') and state='pending') then continue; end if;
    update gh_quo_jobs set state='sending',updated_at=now(),attempts=attempts+1 where id=j.id;
    return jsonb_build_object('id',j.id);
  end loop;
  return '{}';
end $$;

create function public.gh_quo_payload(p_job uuid) returns jsonb language plpgsql set search_path=public,pg_temp as $$
declare j gh_quo_jobs; v gh_visits; token_value text; deadline timestamptz;
begin
  select * into j from gh_quo_jobs where id=p_job and state='sending' for update;
  if not found then return '{}'; end if;
  select * into strict v from gh_visits where id=j.visit_id;
  if gh_quo_valid(j,v) is not true then return '{}'; end if;
  insert into gh_quo_links as links(visit_id,phone,email,expires_at) values(v.id,j.phone,v.client_email,now()+interval '30 days')
    on conflict(visit_id) do update set expires_at=excluded.expires_at,
    token=case when (links.phone,links.email)=(excluded.phone,excluded.email) and links.expires_at>now()
      then links.token else excluded.token end,
    phone=excluded.phone,email=excluded.email returning token into token_value;
  if j.kind='report' and v.amount_cents>0 and not v.issue_ever and not exists(select from gh_events where
    (visit_id=v.id or (visit_id is null and booking_id=v.booking_id)) and (event='issue_opened' or (event='issue_decision' and detail->>'decision'='waived'))) then
    select greatest(v.report_sent_at+interval '24 hours', created_at+interval '24 hours',
      v.visit_date::timestamp at time zone 'America/New_York') into deadline from gh_events where id=gh_quo_report(v);
  end if;
  return jsonb_build_object('id',j.id,'kind',j.kind,'phone',j.phone,'visit',v.id,'booking',v.booking_id,'email',v.client_email,
    'date',v.visit_date,'window',v."window",'name',split_part(btrim(v.cleaner_name),' ',1),
    'report_at',v.report_sent_at,'deadline',deadline,'test',v.is_test,'link_token',token_value);
end $$;

create function public.gh_quo_open_link(p_token text) returns jsonb language sql stable set search_path=public,pg_temp as $$
select coalesce((select jsonb_build_object('visit',v.id,'booking',v.booking_id,'email',v.client_email)
  from gh_quo_links l join gh_visits v on v.id=l.visit_id where l.token=p_token and l.expires_at>now()
    and l.email=v.client_email and l.phone=gh_quo_phone(v.id)
    and not exists(select from gh_visits sibling where sibling.booking_id=v.booking_id and sibling.id<>v.id)),'{}'::jsonb)
$$;

-- Serialize by provider ID because a signed webhook may beat the API response.
create function public.gh_quo_delivery(p_provider_id text,p_status text) returns boolean language plpgsql set search_path=public,pg_temp as $$
declare recorded text;
begin
  if p_provider_id is null or p_status not in ('delivered','failed','undelivered') or p_status is null then return false; end if;
  perform pg_advisory_xact_lock(742903,hashtext(p_provider_id));
  insert into gh_quo_receipts values(p_provider_id,p_status,now()) on conflict do nothing;
  select status into strict recorded from gh_quo_receipts where provider_id=p_provider_id;
  update gh_quo_jobs set state=recorded,updated_at=now(),error_code=case when recorded='delivered' then null else 'carrier_delivery' end
  where provider_id=p_provider_id and state in ('sending','accepted','unknown');
  return true;
end $$;

create function public.gh_quo_finish(p_job uuid,p_result text,p_provider_id text,p_code text) returns boolean language plpgsql set search_path=public,pg_temp as $$
declare j gh_quo_jobs; recorded text; outcome text;
begin
  if p_result not in ('accepted','retry','unknown','failed','obsolete') or p_result is null then return false; end if;
  if p_provider_id is not null then perform pg_advisory_xact_lock(742903,hashtext(p_provider_id)); end if;
  select * into j from gh_quo_jobs where id=p_job and state in ('sending','unknown') for update;
  if not found then return false; end if;
  outcome:=p_result;
  if p_result='accepted' then
    if p_provider_id is null then return false; end if;
    select status into recorded from gh_quo_receipts where provider_id=p_provider_id;
    outcome:=coalesce(recorded,'accepted');
  elsif p_result='retry' then outcome:=case when j.state='sending' and j.attempts<4 then 'pending' else 'failed' end; end if;
  update gh_quo_jobs set state=outcome,provider_id=p_provider_id,error_code=case when recorded in ('failed','undelivered') then 'carrier_delivery' else left(p_code,80) end,
    due_at=case when outcome='pending' then now()+interval '2 minutes'*power(2,j.attempts-1) else due_at end,updated_at=now() where id=j.id;
  return true;
end $$;

create function public.gh_quo_keyword(p_id text,p_phone text,p_keyword text,p_time timestamptz) returns boolean language plpgsql set search_path=public,pg_temp as $$
declare hit gh_visits;
begin
  if p_phone is null or p_keyword is null or p_phone !~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$' or p_id is null or p_time is null or p_keyword not in ('STOP','START','HELP') then return false; end if;
  perform pg_advisory_xact_lock(742902,hashtext(p_phone));
  insert into gh_quo_keywords(provider_id) values(p_id) on conflict do nothing;
  if not found then return true; end if;
  if p_keyword='HELP' then
    select v.* into hit from gh_visits v where gh_quo_phone(v.id)=p_phone order by v.created_at desc limit 1;
    if found then insert into gh_events(visit_id,booking_id,actor,event,detail) values(hit.id,hit.booking_id,'client','quo_help_requested','{}'); end if;
  else
    insert into gh_quo_blocks as b(phone,blocked,changed_at,last_stop)
    values(p_phone,p_keyword='STOP',p_time,case when p_keyword='STOP' then p_time end)
    on conflict(phone) do update set blocked=case when (excluded.changed_at,excluded.blocked)>(b.changed_at,b.blocked)
      then excluded.blocked else b.blocked end,changed_at=greatest(b.changed_at,excluded.changed_at),
      last_stop=greatest(b.last_stop,excluded.last_stop);
    if p_keyword='STOP' then
      update gh_quo_jobs set state='suppressed',updated_at=now() where phone=p_phone and state='pending' and created_at<=p_time;
      delete from gh_quo_links where phone=p_phone and gh_quo_phone(visit_id) is null;
    end if;
  end if;
  return true;
end $$;

-- Explicit non-SMS opt-outs (such as emailed requests) use the same suppression.
create function public.gh_quo_owner_stop(p_visit uuid,p_booking text,p_expected text) returns jsonb language plpgsql set search_path=public,pg_temp as $$
declare current_digits text;
begin
  perform 1 from gh_visits where id=p_visit and booking_id=p_booking for update;
  if not found or p_expected is null or p_expected !~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$' then return '{"stopped":false}'; end if;
  select regexp_replace(detail->>'phone','[^0-9]','','g') into current_digits from gh_events
    where visit_id=p_visit and event='client_contact' order by created_at desc,id desc limit 1;
  if current_digits is null or current_digits not in (right(p_expected,10),substr(p_expected,2)) then return '{"stopped":false}'; end if;
  perform gh_quo_keyword('owner/'||gen_random_uuid(),p_expected,'STOP',clock_timestamp());
  insert into gh_events(visit_id,booking_id,actor,event,detail) values(p_visit,p_booking,'owner','quo_consent_revoked','{}');
  return '{"stopped":true}';
end $$;

do $$ declare r regclass; f regprocedure;
begin
  for r in select oid::regclass from pg_class where relnamespace='public'::regnamespace and relkind='r' and relname like 'gh\_quo\_%' escape '\' loop
    execute format('alter table %s enable row level security',r);
    execute format('revoke all on %s from public,anon,authenticated',r);
    execute format('grant select,insert,update,delete on %s to service_role',r);
  end loop;
  for f in select oid::regprocedure from pg_proc where pronamespace='public'::regnamespace and proname like 'gh\_quo\_%' escape '\' loop
    execute format('revoke all on function %s from public,anon,authenticated',f);
    execute format('grant execute on function %s to service_role',f);
  end loop;
end $$;
commit;
