-- Run against an isolated database with schema.sql and the charge_waived,
-- reclean_fields, transactional_sms and same_cleaner_request migrations applied.
-- Use the standard Supabase roles and service_role grants. All fixtures roll back.
begin;
set local plpgsql.check_asserts = on;

do $$
declare
  rpc regprocedure := 'public.gh_same_cleaner_request(text,uuid,text,text,timestamptz)'::regprocedure;
begin
  assert not has_function_privilege('anon', rpc, 'execute'), 'anon can call the RPC';
  assert not has_function_privilege('authenticated', rpc, 'execute'), 'authenticated can call the RPC';
  assert has_function_privilege('service_role', rpc, 'execute'), 'service role cannot call the RPC';
end $$;

set local role service_role;

-- Report the mismatching state with the relevant scenario when an assertion fails.
create function pg_temp.expect_repeat(action text, visit uuid, booking text, email text,
  publication timestamptz, expected text, scenario text) returns void language plpgsql as $$
declare
  actual text := public.gh_same_cleaner_request(action, visit, booking, email, publication);
begin
  assert actual is not distinct from expected,
    format('%s: expected %s, got %s', scenario, expected, coalesce(actual, 'NULL'));
end $$;

do $$
declare
  booking constant text := 'repeat-cleaner-sql-fixture';
  email constant text := 'client@example.invalid';
  publication timestamptz := now() - interval '26 hours';
  revised timestamptz := publication + interval '1 hour';
  event_time timestamptz := now();
  visit uuid;
  later_visit uuid;
  cleaner uuid;
  saved_request timestamptz;
  reviewed timestamptz;
  before_visit jsonb;
  before_jobs bigint;
  before_events bigint;
  before_visits bigint;
begin
  insert into gh_cleaners(name) values ('Fixture Cleaner') returning id into cleaner;
  insert into gh_visits(booking_id, visit_no, status, client_email, cleaner_id,
    report_status, report_sent_at, amount_cents, sms_opt_in_phone)
  values (booking, 1, 'report_sent', email, cleaner, 'sent', publication, 12900, '+14045550111')
  returning id into visit;
  insert into gh_visits(booking_id, visit_no, status, client_email, cleaner_name)
  values (booking, 2, 'scheduled', email, 'Fixture Cleaner') returning id into later_visit;

  perform pg_temp.expect_repeat(null, visit, booking, email, publication, 'invalid_action', 'null action');
  perform pg_temp.expect_repeat('other', visit, booking, email, publication, 'invalid_action', 'unknown action');
  perform pg_temp.expect_repeat('view_report', visit, booking, 'other@example.invalid', publication, 'visit_not_found', 'different email');
  perform pg_temp.expect_repeat('view_report', visit, booking, null, publication, 'visit_not_found', 'missing email');
  perform pg_temp.expect_repeat('view_report', visit, booking || '-other', email, publication, 'visit_not_found', 'different booking');
  perform pg_temp.expect_repeat('view_report', gen_random_uuid(), booking, email, publication, 'visit_not_found', 'unrelated visit');
  perform pg_temp.expect_repeat('view_report', later_visit, booking, email, publication, 'report_changed', 'another visit on same booking');
  perform pg_temp.expect_repeat('view_report', visit, booking, email, null, 'report_changed', 'no publication');
  perform pg_temp.expect_repeat('view_report', visit, booking, email, revised, 'report_changed', 'different publication');
  assert (select viewed_report_publication is null and same_cleaner_requested_at is null
          from gh_visits where id = visit), 'bad token arguments changed the visit';

  perform pg_temp.expect_repeat('view_report', visit, booking, ' CLIENT@example.invalid ', publication, 'unavailable', 'opened before payment');
  assert (select viewed_report_publication = publication from gh_visits where id = visit), 'prepayment view lost';
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, publication, 'unavailable', 'unpaid request');
  update gh_visits set status = 'payment_pending' where id = visit;
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, publication, 'unavailable', 'payment in flight');
  update gh_visits set status = 'paid', paid_at = now(), payment_intent_id = 'pi_repeat_manual' where id = visit;
  insert into gh_events(visit_id, actor, event, detail)
  values (visit, 'system', 'payment_succeeded', '{"via":"client_approve"}');
  assert exists (select from gh_sms_jobs where visit_id = visit and kind = 'paid'), 'receipt trigger fixture did not run';

  -- A corrected report invalidates the old view, even if this visit was paid already.
  update gh_visits set report_sent_at = revised where id = visit;
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, publication, 'report_changed', 'stale report request');
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'report_not_viewed', 'new version not opened');
  perform pg_temp.expect_repeat('view_report', visit, booking, email, revised, 'available', 'manual payment and corrected report');
  assert (select viewed_report_publication = revised from gh_visits where id = visit), 'new report view lost';

  update gh_visits set report_status = 'draft' where id = visit;
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'report_changed', 'draft report');
  update gh_visits set report_status = 'sent', report_sent_at = null where id = visit;
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'report_changed', 'no report timestamp');
  update gh_visits set report_sent_at = revised, cleaner_id = null, cleaner_name = ' ' where id = visit;
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'unavailable', 'no assigned cleaner');
  update gh_visits set cleaner_name = 'Legacy Cleaner', charge_waived = true where id = visit;
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'unavailable', 'waived row');
  update gh_visits set charge_waived = false, status = 'refunded' where id = visit;
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'unavailable', 'refunded row');
  update gh_visits set status = 'paid', issue_open = true where id = visit;
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'unavailable', 'complaint flag only');
  update gh_visits set issue_open = false, issue_ever = true where id = visit;

  insert into gh_events(visit_id, actor, event, created_at) values (visit, 'client', 'postpay_issue', event_time);
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'unavailable', 'postpayment journal only');
  insert into gh_events(visit_id, actor, event, created_at) values (visit, 'owner', 'issue_resolved', event_time);
  perform pg_temp.expect_repeat('view_report', visit, booking, email, revised, 'available', 'resolution wins timestamp tie');
  insert into gh_events(visit_id, actor, event, created_at) values (visit, 'client', 'issue_followup', event_time);
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'unavailable', 'followup wins timestamp tie');
  insert into gh_events(visit_id, actor, event, created_at)
  values (visit, 'owner', 'issue_resolved', event_time + interval '1 second'),
         (visit, 'client', 'issue_opened', event_time + interval '2 seconds'),
         (visit, 'owner', 'issue_resolved', event_time - interval '1 second');
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'unavailable', 'latest event time wins over insertion order');
  insert into gh_events(visit_id, actor, event, created_at) values (visit, 'owner', 'issue_resolved', event_time + interval '3 seconds');
  insert into gh_events(visit_id, actor, event) values (later_visit, 'client', 'postpay_issue');
  insert into gh_events(visit_id, actor, event, detail) values (visit, 'system', 'payment_refunded', '{"refunded":false}');
  perform pg_temp.expect_repeat('view_report', visit, booking, email, revised, 'available', 'resolved, partial refund, legacy cleaner name');
  assert (select same_cleaner_requested_at is null from gh_visits where id = visit), 'ineligible call recorded a request';

  select count(*) into before_jobs from gh_sms_jobs;
  select count(*) into before_visits from gh_visits;
  select count(*) into before_events from gh_events;
  select to_jsonb(v) - 'same_cleaner_requested_at' into before_visit from gh_visits v where id = visit;
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'requested', 'first request');
  select same_cleaner_requested_at into saved_request from gh_visits where id = visit;
  assert saved_request is not null, 'new request has no date';
  assert (select to_jsonb(v) - 'same_cleaner_requested_at' = before_visit from gh_visits v where id = visit),
    'request mutated another visit field';

  -- now() is constant within this transaction. Model an earlier committed request
  -- to detect retries which accidentally overwrite its first-request timestamp.
  saved_request := saved_request - interval '1 minute';
  update gh_visits set same_cleaner_requested_at = saved_request where id = visit;
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'requested', 'repeat click');
  assert (select same_cleaner_requested_at = saved_request and same_cleaner_reviewed_at is null from gh_visits where id = visit),
    'retry replaced the request';
  reviewed := now();
  update gh_visits set same_cleaner_reviewed_at = reviewed where id = visit;
  perform pg_temp.expect_repeat('view_report', visit, booking, email, revised, 'requested', 'opened again after review');
  perform pg_temp.expect_repeat('request_same_cleaner', visit, booking, email, revised, 'requested', 'retry after review');
  assert (select same_cleaner_requested_at = saved_request and same_cleaner_reviewed_at = reviewed from gh_visits where id = visit),
    'retry reopened the reviewed request';
  assert (select count(*) = before_visits from gh_visits), 'request created a visit';
  assert (select count(*) = before_jobs from gh_sms_jobs), 'request queued a message';
  assert (select count(*) = before_events from gh_events), 'request appended a repeated event';

  -- The automatic payment route also requires a foreground view of this visit's report.
  delete from gh_events where visit_id = later_visit;
  update gh_visits set report_status = 'sent', report_sent_at = revised, status = 'cancelled' where id = later_visit;
  perform pg_temp.expect_repeat('view_report', later_visit, booking, email, revised, 'unavailable', 'cancelled visit with published report');
  update gh_visits set report_status = 'sent', report_sent_at = publication, status = 'paid',
    paid_at = now(), payment_intent_id = 'pi_repeat_auto' where id = later_visit;
  insert into gh_events(visit_id, actor, event, detail)
  values (later_visit, 'system', 'payment_succeeded', '{"via":"timer_24h"}');
  perform pg_temp.expect_repeat('request_same_cleaner', later_visit, booking, email, publication, 'report_not_viewed', 'automatic payment alone');
  perform pg_temp.expect_repeat('view_report', later_visit, booking, email, publication, 'available', 'opened after automatic payment');
  perform pg_temp.expect_repeat('request_same_cleaner', later_visit, booking, email, publication, 'requested', 'request after automatic payment');

  -- A journal entry can commit before a best-effort flag/status update.
  insert into gh_events(visit_id, actor, event, detail)
  values (visit, 'owner', 'issue_decision', '{"decision":"waived"}'),
         (later_visit, 'system', 'payment_refunded', '{"refunded":true}');
  perform pg_temp.expect_repeat('view_report', visit, booking, email, revised, 'unavailable', 'waiver in journal only');
  perform pg_temp.expect_repeat('view_report', later_visit, booking, email, publication, 'unavailable', 'full refund in journal only');
end $$;

rollback;
