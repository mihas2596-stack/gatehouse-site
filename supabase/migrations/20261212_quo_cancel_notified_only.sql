create or replace function public.gh_quo_queue(v gh_visits, p_event gh_events) returns void language plpgsql set search_path=public,pg_temp as $$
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
    -- A request withdrawn before its first notification needs no cancellation text.
    if not exists(select from gh_quo_jobs where visit_id=v.id and phone=n
      and kind in ('confirmed','changed','reminder') and state in ('sending','accepted','unknown','delivered')) then return; end if;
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
