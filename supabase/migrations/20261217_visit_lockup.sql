-- NULL for all existing bookings. Only a client's explicit choice for a
-- specific service date can require the cleaner to confirm locking up.
alter table public.gh_visits add column if not exists lockup_on date;
