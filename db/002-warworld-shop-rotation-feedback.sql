-- WARWORLD V27: weekly shop rotation, player feedback and safe server-only RPC access.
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
revoke all on table public.ds_player_feedback from public, anon, authenticated;
grant all on table public.ds_player_feedback to service_role;

create or replace function public.ww_purchase_shop_item(p_user_id uuid, p_item_id text)
returns jsonb language plpgsql security definer set search_path = public
as $function$
declare v_item public.ww_shop_catalog%rowtype; v_save public.game_saves%rowtype; v_balance bigint; v_now timestamptz := now();
begin
  if p_user_id is null or p_item_id is null or length(trim(p_item_id)) = 0 then raise exception 'INVALID_PURCHASE'; end if;
  select * into v_item from public.ww_shop_catalog where id=p_item_id and active=true
    and (starts_at is null or starts_at<=v_now) and (ends_at is null or ends_at>v_now);
  if not found then return jsonb_build_object('ok',false,'code','ITEM_UNAVAILABLE'); end if;
  insert into public.game_saves(user_id,data,updated_at) values(p_user_id,'{"bank":0}'::jsonb,now()) on conflict(user_id) do nothing;
  select * into v_save from public.game_saves where user_id=p_user_id for update;
  if exists(select 1 from public.ww_shop_purchases where user_id=p_user_id and item_id=p_item_id) then return jsonb_build_object('ok',false,'code','ALREADY_OWNED'); end if;
  v_balance:=case when coalesce(v_save.data->>'bank','') ~ '^[0-9]+$' then (v_save.data->>'bank')::bigint else 0 end;
  if v_balance<v_item.price_credits then return jsonb_build_object('ok',false,'code','INSUFFICIENT_CREDITS','balance',v_balance,'price',v_item.price_credits); end if;
  v_balance:=v_balance-v_item.price_credits;
  update public.game_saves set data=jsonb_set(coalesce(data,'{}'::jsonb),'{bank}',to_jsonb(v_balance),true),updated_at=now() where user_id=p_user_id;
  insert into public.ww_shop_purchases(user_id,item_id,item_name,price_credits) values(p_user_id,p_item_id,v_item.name,v_item.price_credits);
  return jsonb_build_object('ok',true,'itemId',p_item_id,'itemName',v_item.name,'price',v_item.price_credits,'balance',v_balance);
end;
$function$;
revoke execute on function public.ww_purchase_shop_item(uuid,text) from public,anon,authenticated;
grant execute on function public.ww_purchase_shop_item(uuid,text) to service_role;

create or replace function public.ds_admin_redeem_reward_code(p_code_hash text,p_user_id uuid)
returns jsonb language plpgsql set search_path to pg_catalog,public
as $function$
declare v_code public.ds_admin_reward_codes%rowtype; v_save jsonb; v_balance numeric; v_new_balance numeric;
begin
  if p_user_id is null or p_code_hash is null or length(p_code_hash)<>64 then return jsonb_build_object('ok',false,'error','Code ou compte invalide.'); end if;
  select * into v_code from public.ds_admin_reward_codes where code_hash=p_code_hash for update;
  if not found then return jsonb_build_object('ok',false,'error','Code invalide.'); end if;
  if v_code.expires_at is not null and v_code.expires_at<=now() then return jsonb_build_object('ok',false,'error','Ce code a expiré.'); end if;
  if v_code.used_count>=v_code.max_uses then return jsonb_build_object('ok',false,'error','Ce code a déjà atteint sa limite d’utilisation.'); end if;
  insert into public.game_saves(user_id,data,updated_at) values(p_user_id,'{"bank":0,"xp":0}'::jsonb,now()) on conflict(user_id) do nothing;
  select data into v_save from public.game_saves where user_id=p_user_id for update;
  v_balance:=coalesce(nullif(v_save->>v_code.reward_type,'')::numeric,0);
  if v_balance<0 then return jsonb_build_object('ok',false,'error','Le solde actuel est invalide.'); end if;
  v_new_balance:=v_balance+v_code.reward_amount;
  if v_new_balance>9000000000000000000 then return jsonb_build_object('ok',false,'error','Le solde dépasserait la limite autorisée.'); end if;
  update public.game_saves set data=jsonb_set(coalesce(data,'{}'::jsonb),array[v_code.reward_type],to_jsonb(v_new_balance),true),updated_at=now() where user_id=p_user_id;
  update public.ds_admin_reward_codes set used_count=used_count+1 where id=v_code.id;
  insert into public.ds_admin_reward_redemptions(code_id,user_id,reward_type,reward_amount,new_balance) values(v_code.id,p_user_id,v_code.reward_type,v_code.reward_amount,v_new_balance);
  return jsonb_build_object('ok',true,'rewardType',v_code.reward_type,'rewardAmount',v_code.reward_amount,'newBalance',v_new_balance,'usedCount',v_code.used_count+1,'maxUses',v_code.max_uses);
end;
$function$;
revoke execute on function public.ds_admin_redeem_reward_code(text,uuid) from public,anon,authenticated;
grant execute on function public.ds_admin_redeem_reward_code(text,uuid) to service_role;
