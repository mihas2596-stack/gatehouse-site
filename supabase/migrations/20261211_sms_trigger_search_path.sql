-- Cron and other restricted sessions may omit public from their search path.
alter function public.gh_sms_visit_changed() set search_path = public, pg_temp;
alter function public.gh_sms_agreement() set search_path = public, pg_temp;
alter function public.gh_sms_contact_changed() set search_path = public, pg_temp;
