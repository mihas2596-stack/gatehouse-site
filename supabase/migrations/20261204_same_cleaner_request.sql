-- A request belongs to the completed visit. The visit's primary key gives the
-- request one durable slot, including retries after the owner has reviewed it.
alter table public.gh_visits
  add column if not exists viewed_report_publication timestamptz,
  add column if not exists same_cleaner_requested_at timestamptz,
  add column if not exists same_cleaner_reviewed_at timestamptz;

create index if not exists gh_visits_same_cleaner_pending
  on public.gh_visits (same_cleaner_requested_at, id)
  where same_cleaner_requested_at is not null and same_cleaner_reviewed_at is null;

create or replace function public.gh_same_cleaner_request(
  p_action text, p_visit_id uuid, p_booking_id text, p_email text, p_publication timestamptz
) returns text language plpgsql security invoker set search_path = '' as $$
declare
  v public.gh_visits%rowtype;
  last_issue_event text;
begin
  if p_action is null or p_action not in ('view_report','request_same_cleaner') then
    return 'invalid_action';
  end if;
  select * into v from public.gh_visits
    where id = p_visit_id and booking_id = p_booking_id
      and nullif(lower(btrim(client_email)), '') = nullif(lower(btrim(p_email)), '')
    for update;
  if not found then return 'visit_not_found'; end if;
  if p_publication is null or v.report_status is distinct from 'sent'
     or v.report_sent_at is distinct from p_publication then return 'report_changed'; end if;

  if v.status in ('cancelled','refunded') or v.charge_waived is true then return 'unavailable'; end if;

  -- Opening a foreground report can happen before manual or automatic payment.
  if p_action = 'view_report' and v.viewed_report_publication is distinct from p_publication then
    update public.gh_visits set viewed_report_publication = p_publication where id = v.id;
    v.viewed_report_publication := p_publication;
  end if;
  select event into last_issue_event from public.gh_events
    where visit_id = v.id and event in ('issue_opened', 'postpay_issue', 'issue_followup', 'issue_resolved')
    order by created_at desc, id desc limit 1;
  if v.status is distinct from 'paid'
     or (v.cleaner_id is null and nullif(btrim(v.cleaner_name),'') is null)
     or v.issue_open is true or last_issue_event in ('issue_opened', 'postpay_issue', 'issue_followup')
     or exists (select 1 from public.gh_events where visit_id = v.id and
       ((event = 'issue_decision' and detail->>'decision' = 'waived')
        or (event = 'payment_refunded' and detail->'refunded' = 'true'::jsonb))) then
    return 'unavailable';
  end if;
  if v.viewed_report_publication is distinct from p_publication then return 'report_not_viewed'; end if;
  if v.same_cleaner_requested_at is not null then return 'requested'; end if;
  if p_action = 'view_report' then return 'available'; end if;
  update public.gh_visits set same_cleaner_requested_at = now() where id = v.id;
  return 'requested';
end;
$$;

revoke all on function public.gh_same_cleaner_request(text, uuid, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.gh_same_cleaner_request(text, uuid, text, text, timestamptz) to service_role;
