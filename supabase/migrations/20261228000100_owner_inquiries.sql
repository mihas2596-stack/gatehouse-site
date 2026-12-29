create table public.gh_inquiries (
  id uuid primary key default gen_random_uuid(),
  dedup_key text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  name text not null, email text, phone text, service text, zip text, message text,
  status text not null default 'new' check (status in ('new','waiting_cleaner','waiting_client','booked','closed')),
  estimate_cents integer check (estimate_cents > 0)
);
alter table public.gh_inquiries enable row level security;
revoke all on public.gh_inquiries from public, anon, authenticated, service_role;
grant select, insert on public.gh_inquiries to service_role;
grant update (status, estimate_cents, updated_at) on public.gh_inquiries to service_role;
create index gh_inquiries_created on public.gh_inquiries (created_at desc, id desc);
