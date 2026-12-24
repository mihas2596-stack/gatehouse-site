-- Additive. No backfill and no changes to current bookings. Apply before the
-- release. A legacy approval cannot grant access to a new set of instructions.
set local lock_timeout = '4s';
alter table public.gh_visits
  add column if not exists entry_epoch uuid,
  add column if not exists entry_phone_epoch uuid,
  add column if not exists entry_changed_after_start boolean;

create or replace function public.gh_invalidate_entry() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  team_changed boolean := (old.cleaner_id, old.cleaner_profile #>> '{partner,id}', old.reclean_cleaner_id)
    is distinct from (new.cleaner_id, new.cleaner_profile #>> '{partner,id}', new.reclean_cleaner_id);
  rescheduled boolean := (old.visit_date,old."window",old.reclean_date,old.reclean_status)
    is distinct from (new.visit_date,new."window",new.reclean_date,new.reclean_status);
  withdrawn boolean := (old.job_response->>'answer' is distinct from 'declined' and new.job_response->>'answer'='declined')
    or (old.job_response->>'access' is distinct from new.job_response->>'access'
        and new.job_response->>'access' in ('unreachable','cancel_requested'));
begin
  if team_changed or rescheduled or withdrawn or
     (old.entry_epoch,old.entry_method,old.entry_detail,old.entry_notes,old.lockup_on,old.checklist->>'email_only')
     is distinct from
     (new.entry_epoch,new.entry_method,new.entry_detail,new.entry_notes,new.lockup_on,new.checklist->>'email_only')
     or (old.status is distinct from new.status and new.status='cancelled') then
    new.entry_epoch := gen_random_uuid();
    new.entry_phone_epoch := null;
    if jsonb_typeof(new.checklist)='object' then
      new.checklist := new.checklist - 'email_access' - 'email_access_source';
    end if;
    if new.job_response->>'access'='confirmed' then
      new.job_response := new.job_response || '{"access":null}'::jsonb;
    end if;
    if team_changed or rescheduled or new.status='cancelled' then
      -- Includes partner-only changes and A -> B -> A. Never carry a guest
      -- credential across an assignment or give an old lock-up instruction
      -- to a different date.
      update public.gh_visit_access set entry_secret=null, updated_at=clock_timestamp()
        where visit_id=new.id and entry_secret is not null;
      if old.visit_date is distinct from new.visit_date or old.reclean_date is distinct from new.reclean_date then
        new.lockup_on := null;
      end if;
    end if;
    if new.reclean_status='scheduled' then
      new.entry_changed_after_start := false;
    elsif old.checklist->>'started_at' is not null and old.report_status='draft' and new.report_status='draft' then
      new.entry_changed_after_start := true;
    end if;
    new.updated_at := greatest(clock_timestamp(),old.updated_at + interval '1 microsecond');
  elsif new.job_response->>'access'='confirmed' and old.job_response->>'access' is distinct from 'confirmed' then
    -- The existing gh_record_job_response RPC holds this visit's lock and
    -- checks date, revision, assignment, availability and signed link.
    new.entry_epoch := coalesce(new.entry_epoch, gen_random_uuid());
    new.entry_phone_epoch := new.entry_epoch;
  end if;
  if (new.checklist->>'email_access',new.checklist->>'started_at',new.job_response)
      is distinct from (old.checklist->>'email_access',old.checklist->>'started_at',old.job_response) then
    new.updated_at := greatest(clock_timestamp(),old.updated_at + interval '1 microsecond');
  end if;
  return new;
end $$;
revoke all on function public.gh_invalidate_entry() from public, anon, authenticated;
create trigger gh_invalidate_entry before update on public.gh_visits
  for each row execute function public.gh_invalidate_entry();

-- Only server-encrypted ciphertext ever reaches this function. The client
-- cannot run it. One transaction covers both tables and revokes both kinds
-- of permission, even on a note-only edit or an already empty delete.
create or replace function public.gh_write_visit_entry(
  p_id uuid, p_version timestamptz, p_action text, p_method text, p_note text,
  p_secret text, p_secret_action text, p_expires timestamptz, p_cleaner text, p_lockup date
) returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v public.gh_visits%rowtype;
  a public.gh_visit_access%rowtype;
  service_date date;
  assigned text;
  again boolean;
begin
  select * into v from public.gh_visits where id=p_id for update;
  if not found or p_version is null or v.updated_at is distinct from p_version or v.status in ('paid','cancelled') then
    return jsonb_build_object('error','entry_changed');
  end if;
  again := coalesce(v.reclean_status='scheduled',false);
  assigned := case when again then coalesce(v.reclean_cleaner_id, v.cleaner_id::text) else v.cleaner_id::text end;
  service_date := case when again then v.reclean_date::date else v.visit_date end;
  if assigned is distinct from p_cleaner or assigned is null or service_date is null
     or (not again and (v.status <> 'confirmed' or v.report_sent_at is not null or v.report_status not in ('none','draft')))
     or (p_lockup is not null and (service_date is distinct from p_lockup or p_method is distinct from 'arrange'))
     or p_action is null or p_action not in ('save','note','delete','later') then
    return jsonb_build_object('error','entry_changed');
  end if;
  if p_action in ('delete','later') then
    delete from public.gh_visit_access where visit_id=v.id;
  else
    if p_action='save' and (p_method is null or p_method not in ('home','someone','arrange')) then
      return jsonb_build_object('error','entry_changed');
    end if;
    select * into a from public.gh_visit_access where visit_id=v.id for update;
    if a.assigned_cleaner_id is distinct from assigned or a.expires_at is null or a.expires_at<=clock_timestamp() then
      a.entry_secret := null;
    end if;
    if p_action='save' then
      a.entry_method := p_method;
      if p_method<>'arrange' or p_secret_action='delete' then
        a.entry_secret := null;
      elsif p_secret_action='replace' then
        if p_secret is null or p_secret !~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{23,}$' then
          return jsonb_build_object('error','entry_changed');
        end if;
        a.entry_secret := p_secret;
      elsif p_secret_action is distinct from 'keep' then
        return jsonb_build_object('error','entry_changed');
      end if;
    end if;
    insert into public.gh_visit_access(visit_id,booking_id,entry_method,entry_note,entry_secret,assigned_cleaner_id,expires_at,updated_at)
      values (v.id,v.booking_id,a.entry_method,p_note,a.entry_secret,assigned,
        case when a.entry_secret is not null and (p_action='note' or p_secret_action='keep') then a.expires_at else p_expires end,clock_timestamp())
      on conflict (visit_id) do update set entry_method=excluded.entry_method,entry_note=excluded.entry_note,
        entry_secret=excluded.entry_secret,assigned_cleaner_id=excluded.assigned_cleaner_id,
        expires_at=excluded.expires_at,updated_at=excluded.updated_at;
  end if;
  update public.gh_visits set
    entry_method=case when p_action='note' then v.entry_method when p_action='later' then 'decide_later'
      when p_action='delete' then null when p_method='home' then 'home'
      when p_method='someone' then 'other_person' else 'arrange_before' end,
    entry_detail=case when p_action='note' or (p_action='save' and p_method='arrange') then v.entry_detail else null end,
    entry_notes=null,
    lockup_on=case when p_action='note' then v.lockup_on else p_lockup end,
    entry_epoch=gen_random_uuid()
    where id=v.id returning * into v;
  return jsonb_build_object('ok',true,'epoch',v.entry_epoch,'updated_at',v.updated_at);
end $$;
revoke all on function public.gh_write_visit_entry(uuid,timestamptz,text,text,text,text,text,timestamptz,text,date)
  from public, anon, authenticated;
grant execute on function public.gh_write_visit_entry(uuid,timestamptz,text,text,text,text,text,timestamptz,text,date)
  to service_role;
