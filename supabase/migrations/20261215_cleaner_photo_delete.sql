-- Serialize a cleaner's removal with the submit transition on gh_visits.
-- If submit wins, the report is locked. If removal wins, submit's existing
-- updated_at comparison rejects the stale photo snapshot. No storage work
-- is allowed until this transaction returns a confirmed removal.
create function public.gh_cleaner_remove_photo(
  p_visit uuid, p_photo uuid, p_path text, p_revision timestamptz, p_token_hash text
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  v public.gh_visits%rowtype;
  revision timestamptz;
begin
  select * into v from public.gh_visits where id = p_visit for update;
  if not found or v.updated_at is null or v.updated_at is distinct from p_revision
     or v.report_status not in ('none','draft','returned')
     or v.status in ('cancelled','paid','refunded')
     or v.cleaner_token_hash is null or v.cleaner_token_hash is distinct from p_token_hash
     or v.cleaner_token_expires <= clock_timestamp()
     or coalesce((v.checklist #> '{previous_report,paths}') ? p_path, false) then
    return jsonb_build_object('removed',false);
  end if;
  delete from public.gh_photos
    where id = p_photo and visit_id = p_visit and storage_path = p_path
      and kind in ('before','after');
  if not found then
    return jsonb_build_object('removed',false);
  end if;
  update public.gh_visits
    set updated_at = greatest(clock_timestamp(), v.updated_at + interval '1 millisecond')
    where id = p_visit returning updated_at into strict revision;
  return jsonb_build_object('removed',true,'revision',revision);
end;
$$;

revoke all on function public.gh_cleaner_remove_photo(uuid,uuid,text,timestamptz,text) from public, anon, authenticated;
grant execute on function public.gh_cleaner_remove_photo(uuid,uuid,text,timestamptz,text) to service_role;
