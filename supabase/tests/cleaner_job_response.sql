-- Run only on the isolated project after applying the migration.
begin;
do $test$
declare c uuid; a uuid; b uuid; t timestamptz; r jsonb; d date := (now() at time zone 'America/New_York')::date; n integer;
begin
  if has_function_privilege('anon','public.gh_record_job_response(uuid,text,timestamptz,text,integer,integer)','execute') or
    has_function_privilege('authenticated','public.gh_record_job_response(uuid,text,timestamptz,text,integer,integer)','execute') or
    not has_function_privilege('service_role','public.gh_record_job_response(uuid,text,timestamptz,text,integer,integer)','execute')
    then raise exception 'unexpected roles'; end if;
  insert into gh_cleaners(name,active) values ('Test dispatch fixture',true) returning id into c;
  insert into gh_visits(booking_id,cleaner_id,cleaner_name,visit_date,"window",cleaner_token_hash,is_test,status,checklist)
    values ('qa-'||gen_random_uuid(),c,'Fixture',d,'morning','test-a',true,'confirmed','{"free_cancellation":true}') returning id,updated_at into a,t;
  insert into gh_visits(booking_id,cleaner_id,cleaner_name,visit_date,"window",cleaner_token_hash,is_test,status)
    values ('qa-'||gen_random_uuid(),c,'Fixture',d,'10 AM–12 PM','test-b',true,'confirmed') returning id into b;
  r:=gh_record_job_response(a,'test-a',t,'accept',420,660);
  if r#>>'{dispatch,answer}' is distinct from 'accepted' then raise exception 'accept %',r; end if;
  if gh_record_job_response(a,'test-a',t,'decline',420,660)->>'error' is distinct from 'visit_state_changed' then raise exception 'stale'; end if;
  select updated_at into t from gh_visits where id=b;
  if gh_record_job_response(b,'test-b',t,'accept',600,720)->>'error' is distinct from 'schedule_conflict' then raise exception 'overlap'; end if;
  select updated_at into t from gh_visits where id=a;
  perform gh_record_job_response(a,'test-a',t,'accept',420,660);
  select count(*) into n from gh_events where visit_id=a and event='cleaner_job_response';
  if n<>1 then raise exception 'duplicate %',n; end if;
  r:=gh_record_job_response(a,'test-a',t,'unreachable',420,660);
  if r#>>'{dispatch,access}' is distinct from 'unreachable' then raise exception 'unreachable'; end if;
  select updated_at into t from gh_visits where id=a;
  r:=gh_record_job_response(a,'test-a',t,'entry_confirmed',420,660);
  if r#>>'{dispatch,access}' is distinct from 'confirmed' then raise exception 'entry'; end if;
  select updated_at into t from gh_visits where id=a;
  r:=gh_record_job_response(a,'test-a',t,'late',420,660);
  if r#>>'{dispatch,late}' is distinct from 'true' then raise exception 'late'; end if;
  select updated_at into t from gh_visits where id=a;
  r:=gh_record_job_response(a,'test-a',t,'cancel_requested',420,660);
  if r#>>'{dispatch,access}' is distinct from 'cancel_requested' or not exists(select 1 from gh_visits where id=a and status='confirmed') then raise exception 'cancel'; end if;
  update gh_visits set visit_date=d+1,updated_at=clock_timestamp() where id=a returning updated_at into t;
  if (select job_response from gh_visits where id=a) is not null then raise exception 'reschedule'; end if;
  if gh_record_job_response(a,'test-a',t,'entry_confirmed',420,660)->>'error' is distinct from 'check_visit_date' then raise exception 'early'; end if;
  select updated_at into t from gh_visits where id=b;
  r:=gh_record_job_response(b,'test-b',t,'accept',600,720);
  if r#>>'{dispatch,answer}' is distinct from 'accepted' then raise exception 'replacement'; end if;
  select updated_at into t from gh_visits where id=b;
  r:=gh_record_job_response(b,'test-b',t,'decline',600,720);
  if r#>>'{dispatch,answer}' is distinct from 'declined' then raise exception 'decline'; end if;
  update gh_visits set cleaner_id=null where id=b;
  if (select job_response from gh_visits where id=b) is not null then raise exception 'reassignment'; end if;
end $test$;
rollback;
