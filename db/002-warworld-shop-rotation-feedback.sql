-- WARWORLD: scheduled shop rotation and player feedback.
-- Apply once in the Supabase SQL Editor before deploying the matching server version.

alter table public.ww_shop_catalog
  add column if not exists starts_at timestamptz,
  add column if not exists ends_at timestamptz,
  add column if not exists rotation_group text not null default 'weekly',
  add column if not exists sort_order integer not null default 100,
  add column if not exists featured boolean not null default false;

create index if not exists ww_shop_catalog_rotation_idx
  on public.ww_shop_catalog (active, starts_at, ends_at, sort_order);

create table if not exists public.ds_player_feedback (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  category text not null check (category in ('suggestion','bug','balance','other')),
  message text not null check (char_length(message) between 8 and 2000),
  status text not null default 'new' check (status in ('new','reviewing','planned','resolved','closed')),
  created_at timestamptz not null default now()
);

create index if not exists ds_player_feedback_created_idx
  on public.ds_player_feedback (created_at desc);
create index if not exists ds_player_feedback_status_idx
  on public.ds_player_feedback (status, created_at desc);

alter table public.ds_player_feedback enable row level security;
-- All writes/reads are performed by the authenticated server using its service role.
-- No client-side table policy is intentionally created.
