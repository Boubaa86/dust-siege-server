-- Direct PayPal checkout and ownership records for premium WARWORLD mods.
create table if not exists public.ww_mod_paypal_orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  mod_id text not null check (mod_id ~ '^ww-premium-[0-9]{3}-[a-z0-9-]+$'),
  mod_name text not null check (char_length(mod_name) between 2 and 120),
  amount_cents integer not null check (amount_cents between 1 and 100000),
  currency text not null default 'EUR' check (currency = 'EUR'),
  paypal_order_id text unique,
  capture_id text unique,
  status text not null default 'pending' check (status in ('pending','created','paid','failed')),
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
create index if not exists ww_mod_paypal_orders_user_created_idx
  on public.ww_mod_paypal_orders(user_id, created_at desc);

create table if not exists public.ww_mod_purchases (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  mod_id text not null check (mod_id ~ '^ww-premium-[0-9]{3}-[a-z0-9-]+$'),
  mod_name text not null check (char_length(mod_name) between 2 and 120),
  price_cents integer not null check (price_cents between 1 and 100000),
  paypal_order_id text not null unique,
  capture_id text not null unique,
  created_at timestamptz not null default now(),
  unique(user_id, mod_id)
);

alter table public.ww_mod_paypal_orders enable row level security;
alter table public.ww_mod_purchases enable row level security;
revoke all on public.ww_mod_paypal_orders from anon, authenticated;
revoke all on public.ww_mod_purchases from anon, authenticated;
grant all on public.ww_mod_paypal_orders to service_role;
grant all on public.ww_mod_purchases to service_role;

create or replace function public.ww_paypal_fulfill_mod_order(p_internal_order_id uuid, p_capture_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  o public.ww_mod_paypal_orders%rowtype;
  inserted_count integer := 0;
begin
  select * into o from public.ww_mod_paypal_orders where id = p_internal_order_id for update;
  if not found then return jsonb_build_object('ok',false,'code','ORDER_NOT_FOUND'); end if;
  if o.status = 'paid' then
    return jsonb_build_object('ok',true,'alreadyDelivered',true,'modId',o.mod_id);
  end if;
  if o.status not in ('created','pending') then
    return jsonb_build_object('ok',false,'code','ORDER_NOT_PAYABLE');
  end if;
  if p_capture_id is null or length(trim(p_capture_id)) < 5 then
    return jsonb_build_object('ok',false,'code','CAPTURE_ID_INVALID');
  end if;
  insert into public.ww_mod_purchases(user_id,mod_id,mod_name,price_cents,paypal_order_id,capture_id)
  values(o.user_id,o.mod_id,o.mod_name,o.amount_cents,o.paypal_order_id,p_capture_id)
  on conflict (user_id,mod_id) do nothing;
  get diagnostics inserted_count = row_count;
  update public.ww_mod_paypal_orders
    set status='paid', capture_id=p_capture_id, paid_at=now()
    where id=p_internal_order_id;
  return jsonb_build_object('ok',true,'alreadyDelivered',inserted_count=0,'modId',o.mod_id);
exception
  when unique_violation then
    return jsonb_build_object('ok',false,'code','CAPTURE_ALREADY_USED');
end;
$$;
revoke all on function public.ww_paypal_fulfill_mod_order(uuid,text) from public, anon, authenticated;
grant execute on function public.ww_paypal_fulfill_mod_order(uuid,text) to service_role;
