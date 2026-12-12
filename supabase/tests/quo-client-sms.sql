-- Run only in an isolated database with the application schema + migrations.
begin;
do $$ begin
  assert not gh_quo_delivery_hours('2026-12-11T12:59:59Z');
  assert gh_quo_delivery_hours('2026-12-11T13:00:00Z');
  assert not gh_quo_delivery_hours('2026-12-12T01:00:00Z');
  assert gh_quo_delivery_hours('2027-06-11T12:00:00Z');
  assert not gh_quo_delivery_hours('2027-06-12T00:00:00Z');
  assert not has_table_privilege('anon','gh_quo_links','select');
  assert not has_table_privilege('authenticated','gh_quo_jobs','insert');
  assert not has_function_privilege('anon','gh_quo_open_link(text)','execute');
  assert not has_function_privilege('authenticated','gh_quo_claim(boolean,text)','execute');
  assert (select bool_and(relrowsecurity) from pg_class where relkind='r' and relname like 'gh\_quo\_%' escape '\');
end $$;
-- Exercise dispatch deterministically even if CI is outside sending hours.
-- The real quiet-hour boundaries are checked above; this override rolls back.
create or replace function public.gh_quo_delivery_hours(p_at timestamptz) returns boolean language sql stable as $$ select true $$;

do $$
declare
  v gh_visits; other gh_visits; c uuid; c2 uuid; n text:='+17705550107'; p jsonb; job uuid;
  first_token text; day date:=(now() at time zone 'America/New_York')::date+7;
  snap jsonb; j gh_quo_jobs; sent timestamptz:=date_trunc('milliseconds',now()); nextday date;
begin
  insert into gh_cleaners(name) values('Maria Smith') returning id into c;
  insert into gh_cleaners(name) values('Anna Brown') returning id into c2;
  insert into gh_visits(booking_id,status,visit_date,"window",client_email,is_test)
    values('quo-isolated','requested',day,'morning','fixture@example.invalid',true) returning * into v;
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'client','client_contact',
    jsonb_build_object('phone',n,'sms_consent','{"granted":true,"mode":"collect_only","source":"/quote","version":"2026-12-10","text":"fixture"}'::jsonb));
  assert gh_quo_phone(v.id) is null,'historical grants remain inactive';
  update gh_quo_settings set test_enabled=true,test_phone=n;
  -- Our fixtures are a single SQL transaction. Compensate for now() being the
  -- transaction start while settings switches use the actual activation instant.
  update gh_quo_settings set test_since=now()-interval '1 second';
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'client','client_contact',
    jsonb_build_object('phone',n,'sms_consent','{"granted":false,"mode":"quo","source":"/quote","version":"2026-12-10","text":"fixture"}'::jsonb));
  assert gh_quo_phone(v.id) is null,'unchecked';
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'client','client_contact',
    jsonb_build_object('phone',n,'sms_consent','{"granted":true,"mode":"quo","source":"/quote","version":"2026-12-10","text":"fixture"}'::jsonb));
  assert gh_quo_phone(v.id)=n;
  assert gh_quo_claim(true,n)='{}','no SMS for booking or card';
  update gh_visits set status='cancelled' where id=v.id;
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'owner','visit_cancelled','{}');
  assert gh_quo_claim(true,n)='{}','no cancellation before confirmation';
  assert not exists(select from gh_quo_jobs where visit_id=v.id);
  update gh_visits set status='confirmed' where id=v.id;
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'owner','visit_confirmed',
    jsonb_build_object('date',day,'window','morning','arrival_start','07:00'));
  assert gh_quo_claim(true,n)='{}','no unassigned confirmation';
  update gh_visits set cleaner_id=c,cleaner_name='Maria Smith' where id=v.id;
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'owner','cleaner_assigned',jsonb_build_object('cleaner_id',c));
  assert gh_quo_claim(false,null)='{}','pilot cannot send live';
  assert gh_quo_claim(true,'+17705550108')='{}','pilot cannot send to another phone';
  job:=(gh_quo_claim(true,n)->>'id')::uuid; p:=gh_quo_payload(job);
  assert p->>'kind'='confirmed' and p->>'name'='Maria';
  assert gh_quo_claim(true,n)='{}','concurrent/repeated claims cannot re-send';
  first_token:=p->>'link_token';
  assert length(first_token)=32 and gh_quo_open_link(first_token)->>'booking'='quo-isolated';
  assert gh_quo_delivery('SM-q-first','delivered');
  assert gh_quo_finish(job,'accepted','SM-q-first',null);
  assert (select state='delivered' from gh_quo_jobs where id=job),'early delivery survives API acknowledgement';
  perform gh_quo_delivery('SM-q-first','failed');
  assert (select state='delivered' from gh_quo_jobs where id=job),'out-of-order terminal callbacks';
  assert exists(select from gh_quo_jobs where kind='reminder' and due_at=((day+time '07:00') at time zone 'America/New_York')-interval '24 hours');
  update gh_visits set cleaner_id=c2,cleaner_name='Anna Brown',visit_date=day+1,"window"='midday' where id=v.id;
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'owner','cleaner_assigned',jsonb_build_object('cleaner_id',c2)),
    (v.id,'owner','visit_confirmed',jsonb_build_object('date',day+1,'window','midday','arrival_start','11:00'));
  job:=(gh_quo_claim(true,n)->>'id')::uuid; p:=gh_quo_payload(job);
  assert p->>'kind'='changed' and p->>'name'='Anna' and p->>'date'=(day+1)::text and p->>'link_token'=first_token;
  assert (select count(*)=1 from gh_quo_jobs where kind='changed');
  assert (select count(*)=1 from gh_quo_jobs where kind='reminder' and state='pending');
  perform gh_quo_finish(job,'unknown',null,'transport');
  assert gh_quo_claim(true,n)='{}','ambiguous submission cannot be replayed';
  update gh_visits set status='report_sent',amount_cents=10000,visit_date=day-9,report_sent_at=sent,report_email_id='E1',report_status='sent' where id=v.id;
  insert into gh_events(visit_id,actor,event,detail,created_at) values(v.id,'owner','report_sent',
    jsonb_build_object('report_sent_at',sent,'email_sent',true,'photo_ids',jsonb_build_array(gen_random_uuid())),sent);
  assert gh_quo_claim(true,n)='{}','report with missing advertised photo cannot be sent';
  insert into gh_events(visit_id,actor,event,detail,created_at) values(v.id,'owner','report_sent',jsonb_build_object('report_sent_at',sent,'email_sent',true,'photo_ids','[]'::jsonb),now());
  job:=(gh_quo_claim(true,n)->>'id')::uuid; p:=gh_quo_payload(job);
  assert p->>'kind'='report' and (p->>'deadline')::timestamptz=now()+interval '24 hours' and p->>'link_token'=first_token;
  update gh_visits set issue_open=true,issue_ever=true where id=v.id;
  assert gh_quo_payload(job)='{}','new complaint cancels report send';
  update gh_visits set issue_open=false where id=v.id;
  assert gh_quo_payload(job)->>'deadline' is null,'a resolved concern permanently blocks promise of auto-charge';
  perform gh_quo_finish(job,'accepted','SM-report',null);
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'system','payment_requires_action','{}');
  job:=(gh_quo_claim(true,n)->>'id')::uuid;
  assert gh_quo_payload(job)->>'kind'='payment_issue';
  perform gh_quo_finish(job,'retry',null,'http_429');
  assert (select state='pending' and due_at>now() from gh_quo_jobs where id=job);
  begin
    insert into gh_visits(booking_id,visit_no) values('quo-isolated',2);
    assert gh_quo_open_link(first_token)='{}','booking-scoped legacy endpoints must never expose another visit';
    raise exception 'test rollback' using errcode='P0002';
  exception when no_data_found then null; end;
  perform gh_quo_keyword('help-1',n,'HELP',now());
  perform gh_quo_keyword('help-1',n,'HELP',now());
  assert (select count(*)=1 from gh_events where event='quo_help_requested');
  assert gh_quo_owner_stop(v.id,'wrong',n)='{"stopped":false}';
  assert gh_quo_owner_stop(v.id,'quo-isolated','+17705550109')='{"stopped":false}';
  assert gh_quo_owner_stop(v.id,'quo-isolated',n)='{"stopped":true}';
  assert gh_quo_open_link(first_token)='{}','explicit revocation invalidates link';
  assert gh_quo_phone(v.id) is null and (select state='suppressed' from gh_quo_jobs where id=job);
  perform gh_quo_keyword('start-later',n,'START',clock_timestamp()+interval '1 second');
  assert gh_quo_phone(v.id) is null,'START alone cannot revive old booking consent';
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'system','payment_succeeded','{}');
  update gh_visits set status='paid',paid_at=now() where id=v.id;
  assert gh_quo_claim(true,n)='{}','successful payment is email only';
end $$;

do $$
declare c uuid; v gh_visits; n text:='+17705550107'; day date; j uuid; s jsonb;
begin
  -- A separate number has never opted out.
  n:='+17705550108';
  update gh_quo_settings set test_phone=n;
  update gh_quo_settings set test_since=now()-interval '1 second';
  insert into gh_cleaners(name) values('Carmen') returning id into c;
  day:=(now() at time zone 'America/New_York')::date+1;
  insert into gh_visits(booking_id,status,visit_date,"window",cleaner_id,cleaner_name,client_email,is_test)
    values('quo-second','confirmed',day,'morning',c,'Carmen','isolated@example.invalid',true) returning * into v;
  update gh_quo_settings set test_since=now()-interval '3 days';
  insert into gh_events(visit_id,actor,event,detail,created_at) values(v.id,'client','client_contact',
    jsonb_build_object('phone',n,'sms_consent','{"granted":true,"mode":"quo","source":"/quote","version":"2026-12-10","text":"fixture"}'::jsonb),now()-interval '2 days');
  -- Scenario independent of suite time: the confirmation was 23 hours before arrival.
  insert into gh_events(visit_id,actor,event,detail,created_at) values(v.id,'owner','visit_confirmed',
    jsonb_build_object('date',day,'window','morning','arrival_start','07:00'),((day+time '07:00') at time zone 'America/New_York')-interval '23 hours');
  j:=(gh_quo_claim(true,n)->>'id')::uuid;
  assert j is not null and gh_quo_payload(j)->>'kind'='confirmed';
  assert not exists(select from gh_quo_jobs where visit_id=v.id and kind='reminder'),'late confirmation has no second reminder';
  perform gh_quo_finish(j,'accepted','SM-second',null);
  update gh_visits set status='cancelled' where id=v.id;
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'owner','visit_cancelled','{}');
  j:=(gh_quo_claim(true,n)->>'id')::uuid;
  assert gh_quo_payload(j)->>'kind'='cancelled';
  insert into gh_events(visit_id,actor,event,detail) values(v.id,'owner','client_contact','{"phone":"17705550109"}');
  assert gh_quo_payload(j)='{}','recipient change after claim invalidates send';
  perform gh_quo_finish(j,'obsolete',null,'stale');
  update gh_visits set status='confirmed',visit_date='2027-03-14' where id=v.id returning * into v;
  insert into gh_events(visit_id,actor,event,detail,created_at) values(v.id,'owner','visit_confirmed',
    jsonb_build_object('date',v.visit_date,'window','morning','arrival_start','07:00'),now()+interval '12 hours');
  select gh_quo_schedule(v) into s;
  assert (s->>'start')::timestamptz='2027-03-14T11:00:00Z'::timestamptz;
  update gh_visits set visit_date='2027-11-07' where id=v.id returning * into v;
  insert into gh_events(visit_id,actor,event,detail,created_at) values(v.id,'owner','visit_confirmed',
    jsonb_build_object('date',v.visit_date,'window','morning','arrival_start','07:00'),now()+interval '1 day');
  select gh_quo_schedule(v) into s;
  assert (s->>'start')::timestamptz='2027-11-07T12:00:00Z'::timestamptz;
end $$;
rollback;
