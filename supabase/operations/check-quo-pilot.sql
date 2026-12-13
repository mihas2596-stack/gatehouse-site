-- Isolated gatehouse-test only. Run A and B SEPARATELY. pg_net starts after commit.
-- A: No credentials, tokens, visit IDs or payloads. Both dispatch switches must be off.
with pilot as (
  select decrypted_secret as origin from vault.decrypted_secrets
  where name='gatehouse_quo_pilot_origin'
    and decrypted_secret='https://sms-pilot.gatehousehomecleaning.com'
    and exists(select from public.gh_quo_settings where not test_enabled and not live_enabled)
)
select net.http_get(url:=origin||'/api/visit?sms=1',timeout_milliseconds:=45000) as worker_id,
       net.http_get(url:=origin||'/api/resend-webhook?provider=quo',timeout_milliseconds:=45000) as receiver_id
from pilot;

-- B: Replace the two NULLs with A's IDs. No row in A or anything except true means stop.
-- Only the expected unauthenticated responses count. A login page may return HTTP 200.
-- This does not verify worker credentials, webhook signatures or delivery.
with probes(worker_id,receiver_id) as (values (null::bigint,null::bigint))
select w.status_code as worker_http, r.status_code as receiver_http,
  w.error_msg is not null or r.error_msg is not null as network_error,
  coalesce(w.error_msg is null and r.error_msg is null and w.status_code=403 and coalesce(w.content,'')=''
    and w.headers->>'referrer-policy'='no-referrer'
    and w.headers->>'cache-control' like '%no-store%'
    and r.status_code=405 and r.content_type like 'application/json%'
    and length(r.content)<256 and r.content ~ '^\s*\{\s*"ok"\s*:\s*false\s*,\s*"error"\s*:\s*"method_not_allowed"\s*\}\s*$'
    and exists(select from public.gh_quo_settings where not test_enabled and not live_enabled),
    false) as routes_reachable
from probes p
left join net._http_response w on w.id=p.worker_id and w.created>now()-interval '5 minutes'
left join net._http_response r on r.id=p.receiver_id and r.created>now()-interval '5 minutes';
