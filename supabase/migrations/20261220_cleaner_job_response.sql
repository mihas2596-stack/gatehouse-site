-- A reply belongs to one cleaner, date and arrival window. The API can
-- roll back independently: previous releases simply ignore this column.
set local lock_timeout = '4s';
alter table public.gh_visits add column job_response jsonb;

create function public.gh_clear_job_response() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  if (new.cleaner_id,new.visit_date,new."window") is distinct from
     (old.cleaner_id,old.visit_date,old."window") then
    new.job_response := null;
  end if;
  return new;
end $$;
revoke all on function public.gh_clear_job_response() from public, anon, authenticated;
create trigger gh_clear_job_response before update of cleaner_id, visit_date, "window" on public.gh_visits
  for each row when (old.job_response is not null) execute function public.gh_clear_job_response();

-- The existing server resolves the signed link and parses the stored window.
-- Serialize concurrent offers for one cleaner before checking for overlaps.
create function public.gh_record_job_response(
  p_id uuid, p_link text, p_version timestamptz, p_choice text, p_start integer, p_end integer
) returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v public.gh_visits%rowtype;
  c uuid;
  changed_at timestamptz;
  answer text;
  access_state text;
  late boolean;
  reply jsonb;
  today date := (now() at time zone 'America/New_York')::date;
begin
  if p_choice is null or p_choice not in ('accept','decline','late','entry_confirmed','unreachable','cancel_requested')
     or p_start is null or p_end is null or p_start < 0 or p_start >= p_end or p_end >= 1440 then
    return jsonb_build_object('error','invalid_request');
  end if;
  select cleaner_id into c from gh_visits where id=p_id;
  perform 1 from gh_cleaners where id=c and active for update;
  if not found then return jsonb_build_object('error','visit_state_changed'); end if;
  select * into v from gh_visits where id=p_id for update;
  if not found or v.cleaner_id is distinct from c or v.cleaner_token_hash is null
    or v.cleaner_token_hash is distinct from p_link or v.cleaner_token_expires<=clock_timestamp()
    or v.updated_at is distinct from p_version or v.visit_date is null or v.visit_date<today
    or nullif(btrim(v."window"),'') is null or v.status not in ('requested','scheduled','confirmed')
    or v.report_status<>'none' or v.report_sent_at is not null
    or v.checklist->>'started_at' is not null or v.reclean_status='scheduled' or v.issue_open then
    return jsonb_build_object('error','visit_state_changed');
  end if;
  if p_choice not in ('accept','decline') and (v.visit_date<>today or v.status<>'confirmed') then
    return jsonb_build_object('error','check_visit_date');
  end if;
  answer := v.job_response->>'answer';
  access_state := v.job_response->>'access';
  late := coalesce((v.job_response->>'late')::boolean,false);
  if answer='declined' or access_state='cancel_requested' then
    return jsonb_build_object('error','visit_state_changed');
  end if;
  if p_choice='decline' then
    answer := 'declined';
    access_state := null;
    late := false;
  else
    if p_choice in ('accept','entry_confirmed','late') and answer is distinct from 'accepted' then
      if exists(select from gh_visits b where b.id<>v.id and b.cleaner_id=c and b.visit_date=v.visit_date
        and b.is_test is not distinct from v.is_test and b.status in ('requested','scheduled','confirmed')
        and b.report_status in ('none','draft') and b.job_response->>'answer'='accepted'
        and (b.job_response->>'start_min')::integer < p_end and (b.job_response->>'end_min')::integer > p_start) then
        return jsonb_build_object('error','schedule_conflict');
      end if;
      answer := 'accepted';
    end if;
    if p_choice='late' then late := true;
    elsif p_choice='entry_confirmed' then access_state := 'confirmed';
    elsif p_choice in ('unreachable','cancel_requested') then access_state := p_choice;
    end if;
  end if;
  reply := jsonb_build_object('answer',answer,'late',late,'access',access_state,'start_min',p_start,'end_min',p_end);
  changed_at := v.updated_at;
  if reply is distinct from v.job_response then
    update gh_visits set job_response=reply,updated_at=clock_timestamp() where id=v.id returning updated_at into changed_at;
    insert into gh_events(visit_id,booking_id,actor,event,detail)
    values (v.id,v.booking_id,'cleaner','cleaner_job_response',jsonb_build_object('choice',p_choice,'date',v.visit_date,'window',v."window"));
  end if;
  return jsonb_build_object('ok',true,'dispatch',jsonb_build_object('answer',answer,'late',late,
    'access',access_state,'version',changed_at,'today',v.visit_date=today));
end $$;
revoke all on function public.gh_record_job_response(uuid,text,timestamptz,text,integer,integer) from public, anon, authenticated;
grant execute on function public.gh_record_job_response(uuid,text,timestamptz,text,integer,integer) to service_role;
