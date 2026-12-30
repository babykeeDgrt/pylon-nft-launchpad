-- Pylon NFT Launchpad Drops schema (Supabase Postgres)
-- Stores metadata & launch settings for collections launched through Pylon NFT Launchpad only.
-- Never stores wallet spend secrets, master secrets, or mnemonic phrases.

create extension if not exists pgcrypto;

-- Shared updated_at trigger helper
create or replace function public.set_drops_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.set_drops_updated_at() from public, anon, authenticated;

-- 1. Drops (one row per Launchpad-launched collection)
create table if not exists public.drops (
  collection_id text primary key
    check (collection_id ~ '^[0-9a-f]{64}$'),
  creator_address text not null
    check (creator_address ~ '^o1[a-z0-9]{6,126}$'),
  creator_token_hash text not null
    check (creator_token_hash ~ '^[0-9a-f]{64}$'),
  name text not null
    check (char_length(name) between 1 and 64),
  description text
    check (description is null or char_length(description) <= 1000),
  website text
    check (website is null or (char_length(website) <= 2048 and website ~ '^https://')),
  cover_image_hash text
    check (cover_image_hash is null or cover_image_hash ~ '^[0-9a-f]{64}$'),
  collection_metadata_hash text not null
    check (collection_metadata_hash ~ '^[0-9a-f]{64}$'),
  total_supply integer not null
    check (total_supply >= 1),
  minted_count integer not null default 0
    check (minted_count >= 0 and minted_count <= total_supply),
  listed_count integer not null default 0
    check (listed_count >= 0 and listed_count <= total_supply),
  sold_count integer not null default 0
    check (sold_count >= 0 and sold_count <= total_supply),
  -- Stored as canonical unsigned decimal text so PostgREST JSON never loses u64 precision.
  mint_price_micronoid text not null
    check (
      mint_price_micronoid ~ '^[1-9][0-9]{0,18}$'
      and case
        when mint_price_micronoid ~ '^[1-9][0-9]{0,18}$'
          then mint_price_micronoid::numeric <= 9223372036854575807
        else false
      end
    ),
  allowlist_enabled boolean not null default false,
  allowlist_start_at timestamptz,
  allowlist_price_micronoid text
    check (
      allowlist_price_micronoid is null
      or (
        allowlist_price_micronoid ~ '^[1-9][0-9]{0,18}$'
        and case
          when allowlist_price_micronoid ~ '^[1-9][0-9]{0,18}$'
            then allowlist_price_micronoid::numeric <= 9223372036854575807
          else false
        end
      )
    ),
  start_at timestamptz,
  end_at timestamptz,
  start_height bigint
    check (start_height is null or start_height >= 1),
  end_height bigint
    check (end_height is null or end_height >= 1),
  max_per_address integer
    check (max_per_address is null or max_per_address >= 1),
  max_per_tx integer not null default 128
    check (max_per_tx between 1 and 128),
  listing_strategy text not null default 'list_now'
    check (listing_strategy in ('list_now', 'list_when_live')),
  proof_receipt_txid text not null
    check (proof_receipt_txid ~ '^[0-9a-f]{64}$'),
  published boolean not null default true,
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint drops_valid_time_window check (
    start_at is null or end_at is null or end_at > start_at
  ),
  constraint drops_valid_height_window check (
    start_height is null or end_height is null or end_height > start_height
  ),
  constraint drops_valid_allowlist_window check (
    not allowlist_enabled
    or allowlist_start_at is null
    or start_at is null
    or allowlist_start_at < start_at
  )
);

create index if not exists idx_drops_published_created
  on public.drops (published, created_at desc);
create index if not exists idx_drops_schedule
  on public.drops (published, allowlist_start_at, start_at, end_at);
create index if not exists idx_drops_creator
  on public.drops (creator_address);

drop trigger if exists trg_drops_updated_at on public.drops;
create trigger trg_drops_updated_at
  before update on public.drops
  for each row execute function public.set_drops_updated_at();

-- 2. Drop Editions (per-serial metadata, traits, rarity, and listing/sale state)
create table if not exists public.drop_editions (
  collection_id text not null
    references public.drops(collection_id) on delete cascade,
  serial integer not null
    check (serial >= 1),
  name text
    check (name is null or char_length(name) <= 64),
  metadata_hash text not null
    check (metadata_hash ~ '^[0-9a-f]{64}$'),
  image_hash text
    check (image_hash is null or image_hash ~ '^[0-9a-f]{64}$'),
  attributes jsonb not null default '[]'::jsonb
    check (jsonb_typeof(attributes) = 'array'),
  rarity_score numeric(18, 3),
  rarity_rank integer
    check (rarity_rank is null or rarity_rank >= 1),
  status text not null default 'unlisted'
    check (status in ('unlisted', 'listed', 'sold', 'cancelled')),
  owner_address text
    check (owner_address is null or owner_address ~ '^o1[a-z0-9]{6,126}$'),
  ask_micronoid text
    check (
      ask_micronoid is null
      or (
        ask_micronoid ~ '^[1-9][0-9]{0,18}$'
        and case
          when ask_micronoid ~ '^[1-9][0-9]{0,18}$'
            then ask_micronoid::numeric <= 9223372036854575807
          else false
        end
      )
    ),
  listing_expiry_height bigint
    check (listing_expiry_height is null or listing_expiry_height >= 1),
  listed_txid text
    check (listed_txid is null or listed_txid ~ '^[0-9a-f]{64}$'),
  sold_txid text
    check (sold_txid is null or sold_txid ~ '^[0-9a-f]{64}$'),
  buyer_address text
    check (buyer_address is null or buyer_address ~ '^o1[a-z0-9]{6,126}$'),
  sold_price_micronoid text
    check (
      sold_price_micronoid is null
      or (
        sold_price_micronoid ~ '^[1-9][0-9]{0,18}$'
        and case
          when sold_price_micronoid ~ '^[1-9][0-9]{0,18}$'
            then sold_price_micronoid::numeric <= 9223372036854575807
          else false
        end
      )
    ),
  sold_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (collection_id, serial)
);

create index if not exists idx_drop_editions_collection_status
  on public.drop_editions (collection_id, status);
create index if not exists idx_drop_editions_collection_buyer
  on public.drop_editions (collection_id, buyer_address)
  where buyer_address is not null;
create index if not exists idx_drop_editions_collection_rank
  on public.drop_editions (collection_id, rarity_rank)
  where rarity_rank is not null;

drop trigger if exists trg_drop_editions_updated_at on public.drop_editions;
create trigger trg_drop_editions_updated_at
  before update on public.drop_editions
  for each row execute function public.set_drops_updated_at();

-- 3. Drop Allowlist (PRIVATE: no public SELECT/write policies)
create table if not exists public.drop_allowlist (
  collection_id text not null
    references public.drops(collection_id) on delete cascade,
  address text not null
    check (address ~ '^o1[a-z0-9]{6,126}$'),
  max_allocation integer
    check (max_allocation is null or max_allocation >= 1),
  created_at timestamptz not null default now(),
  primary key (collection_id, address)
);

create index if not exists idx_drop_allowlist_collection
  on public.drop_allowlist (collection_id);

-- 4. Drop Reservations (PRIVATE: short-TTL soft locks managed strictly by server)
create table if not exists public.drop_reservations (
  id uuid not null default gen_random_uuid(),
  collection_id text not null
    references public.drops(collection_id) on delete cascade,
  serial integer not null,
  buyer_address text not null
    check (buyer_address ~ '^o1[a-z0-9]{6,126}$'),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  primary key (collection_id, serial),
  foreign key (collection_id, serial)
    references public.drop_editions(collection_id, serial) on delete cascade
);

create index if not exists idx_drop_reservations_collection_buyer
  on public.drop_reservations (collection_id, buyer_address);
create index if not exists idx_drop_reservations_expires
  on public.drop_reservations (expires_at);
create index if not exists idx_drop_reservations_id
  on public.drop_reservations (id);

-- 5. Drop Activity Feed
create table if not exists public.drop_activity (
  id uuid primary key default gen_random_uuid(),
  collection_id text not null
    references public.drops(collection_id) on delete cascade,
  type text not null
    check (type in ('created', 'minted', 'listed', 'sold', 'cancelled', 'schedule_updated', 'allowlist_updated')),
  serial integer
    check (serial is null or serial >= 1),
  actor_address text
    check (actor_address is null or actor_address ~ '^o1[a-z0-9]{6,126}$'),
  price_micronoid text
    check (
      price_micronoid is null
      or (
        price_micronoid ~ '^[1-9][0-9]{0,18}$'
        and case
          when price_micronoid ~ '^[1-9][0-9]{0,18}$'
            then price_micronoid::numeric <= 9223372036854575807
          else false
        end
      )
    ),
  txid text
    check (txid is null or txid ~ '^[0-9a-f]{64}$'),
  details jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_drop_activity_collection_created
  on public.drop_activity (collection_id, created_at desc);

-- ==========================================================================
-- Row Level Security & Least-Privilege Grants
-- ==========================================================================

alter table public.drops enable row level security;
alter table public.drop_editions enable row level security;
alter table public.drop_allowlist enable row level security;
alter table public.drop_reservations enable row level security;
alter table public.drop_activity enable row level security;

revoke all on table public.drops from anon, authenticated;
revoke all on table public.drop_editions from anon, authenticated;
revoke all on table public.drop_allowlist from anon, authenticated;
revoke all on table public.drop_reservations from anon, authenticated;
revoke all on table public.drop_activity from anon, authenticated;

-- Explicit column-level SELECT grant on drops so creator_token_hash is never exposed publicly.
grant select (
  collection_id,
  creator_address,
  name,
  description,
  website,
  cover_image_hash,
  collection_metadata_hash,
  total_supply,
  minted_count,
  listed_count,
  sold_count,
  mint_price_micronoid,
  allowlist_enabled,
  allowlist_start_at,
  allowlist_price_micronoid,
  start_at,
  end_at,
  start_height,
  end_height,
  max_per_address,
  max_per_tx,
  listing_strategy,
  proof_receipt_txid,
  published,
  synced_at,
  created_at,
  updated_at
) on table public.drops to anon, authenticated;

grant select on table public.drop_editions to anon, authenticated;
grant select on table public.drop_activity to anon, authenticated;

grant all on table public.drops to service_role;
grant all on table public.drop_editions to service_role;
grant all on table public.drop_allowlist to service_role;
grant all on table public.drop_reservations to service_role;
grant all on table public.drop_activity to service_role;

drop policy if exists drops_public_read on public.drops;
create policy drops_public_read
  on public.drops
  for select
  to anon, authenticated
  using (published = true);

drop policy if exists drop_editions_public_read on public.drop_editions;
create policy drop_editions_public_read
  on public.drop_editions
  for select
  to anon, authenticated
  using (
    exists (
      select 1
      from public.drops d
      where d.collection_id = drop_editions.collection_id
        and d.published = true
    )
  );

drop policy if exists drop_activity_public_read on public.drop_activity;
create policy drop_activity_public_read
  on public.drop_activity
  for select
  to anon, authenticated
  using (
    exists (
      select 1
      from public.drops d
      where d.collection_id = drop_activity.collection_id
        and d.published = true
    )
  );

-- Note: drop_allowlist and drop_reservations intentionally have NO anon/authenticated grants or policies.
-- All mutations run exclusively on the Launchpad server using SUPABASE_SECRET_KEY (service_role).

-- ==========================================================================
-- Atomic Reservation RPC (server/service_role only, SECURITY INVOKER)
-- ==========================================================================

create or replace function public.reserve_drop_editions(
  p_collection_id text,
  p_buyer_address text,
  p_serials integer[] default null,
  p_quantity integer default null,
  p_ttl_seconds integer default 120,
  p_now timestamptz default now()
)
returns table (
  reservation_id uuid,
  serials integer[],
  expires_at timestamptz,
  ask_micronoid text
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_drop public.drops%rowtype;
  v_ttl integer := greatest(15, least(coalesce(p_ttl_seconds, 120), 900));
  v_expires_at timestamptz := p_now + make_interval(secs => v_ttl);
  v_res_id uuid := gen_random_uuid();
  v_phase text;
  v_allowlisted boolean := false;
  v_al_cap integer := null;
  v_effective_cap integer := null;
  v_purchased integer := 0;
  v_active_reserved integer := 0;
  v_requested integer;
  v_selected integer[];
  v_ask text;
begin
  if p_buyer_address !~ '^o1[a-z0-9]{6,126}$' then
    raise exception 'Invalid buyer address' using errcode = '22023';
  end if;

  -- Lock parent drop row to serialize allowance checks and prevent concurrent oversell.
  select *
  into v_drop
  from public.drops d
  where d.collection_id = p_collection_id
  for update;

  if not found or not v_drop.published then
    raise exception 'Drop not found' using errcode = 'P0002';
  end if;

  -- Purge expired reservations for this collection first.
  delete from public.drop_reservations r
  where r.collection_id = p_collection_id
    and r.expires_at <= p_now;

  -- Check schedule phase (time-based; height bounds also checked by server).
  if v_drop.sold_count >= v_drop.total_supply then
    raise exception 'Drop is sold out' using errcode = 'P0001';
  end if;

  if v_drop.end_at is not null and p_now >= v_drop.end_at then
    raise exception 'Drop has ended' using errcode = 'P0001';
  end if;

  if v_drop.allowlist_enabled and v_drop.allowlist_start_at is not null then
    if p_now < v_drop.allowlist_start_at then
      raise exception 'Drop has not started yet' using errcode = 'P0001';
    elsif v_drop.start_at is not null and p_now < v_drop.start_at then
      v_phase := 'allowlist';
    else
      v_phase := 'live';
    end if;
  elsif v_drop.start_at is not null and p_now < v_drop.start_at then
    raise exception 'Drop has not started yet' using errcode = 'P0001';
  else
    v_phase := 'live';
  end if;

  select true, a.max_allocation
  into v_allowlisted, v_al_cap
  from public.drop_allowlist a
  where a.collection_id = p_collection_id
    and a.address = p_buyer_address;

  if not found then
    v_allowlisted := false;
    v_al_cap := null;
  end if;

  if v_phase = 'allowlist' and not v_allowlisted then
    raise exception 'Wallet is not on the allowlist for this phase' using errcode = '42501';
  end if;

  -- Determine requested quantity.
  if p_serials is not null and array_length(p_serials, 1) > 0 then
    v_requested := (select count(distinct s) from unnest(p_serials) as s);
  else
    v_requested := coalesce(p_quantity, 1);
  end if;

  if v_requested < 1 then
    raise exception 'Quantity must be at least 1' using errcode = '22023';
  end if;

  if v_requested > v_drop.max_per_tx then
    raise exception 'Quantity exceeds max per transaction (%)', v_drop.max_per_tx using errcode = 'P0001';
  end if;

  -- Compute effective per-address cap.
  if v_phase = 'allowlist' and v_al_cap is not null then
    if v_drop.max_per_address is not null then
      v_effective_cap := least(v_drop.max_per_address, v_al_cap);
    else
      v_effective_cap := v_al_cap;
    end if;
  else
    v_effective_cap := v_drop.max_per_address;
  end if;

  if v_effective_cap is not null then
    select count(*)::integer
    into v_purchased
    from public.drop_editions e
    where e.collection_id = p_collection_id
      and e.status = 'sold'
      and e.buyer_address = p_buyer_address;

    select count(*)::integer
    into v_active_reserved
    from public.drop_reservations r
    where r.collection_id = p_collection_id
      and r.buyer_address = p_buyer_address
      and r.expires_at > p_now;

    if v_purchased + v_active_reserved + v_requested > v_effective_cap then
      raise exception 'Quantity exceeds wallet allocation cap (%)', v_effective_cap using errcode = 'P0001';
    end if;
  end if;

  -- Select and lock listed, unreserved editions.
  if p_serials is not null and array_length(p_serials, 1) > 0 then
    select array_agg(e.serial order by e.serial)
    into v_selected
    from (
      select ed.serial
      from public.drop_editions ed
      where ed.collection_id = p_collection_id
        and ed.serial = any(p_serials)
        and ed.status = 'listed'
        and not exists (
          select 1 from public.drop_reservations r
          where r.collection_id = ed.collection_id
            and r.serial = ed.serial
            and r.expires_at > p_now
        )
      order by ed.serial
      for update
    ) e;

    if coalesce(array_length(v_selected, 1), 0) <> v_requested then
      raise exception 'One or more requested editions are unavailable or already reserved' using errcode = '40001';
    end if;
  else
    select array_agg(e.serial order by e.serial)
    into v_selected
    from (
      select ed.serial
      from public.drop_editions ed
      where ed.collection_id = p_collection_id
        and ed.status = 'listed'
        and not exists (
          select 1 from public.drop_reservations r
          where r.collection_id = ed.collection_id
            and r.serial = ed.serial
            and r.expires_at > p_now
        )
      order by ed.serial
      limit v_requested
      for update skip locked
    ) e;

    if coalesce(array_length(v_selected, 1), 0) < v_requested then
      raise exception 'Not enough listed editions available to reserve' using errcode = '40001';
    end if;
  end if;

  insert into public.drop_reservations (id, collection_id, serial, buyer_address, expires_at)
  select v_res_id, p_collection_id, s, p_buyer_address, v_expires_at
  from unnest(v_selected) as s;

  v_ask := case
    when v_phase = 'allowlist' and v_drop.allowlist_price_micronoid is not null
      then v_drop.allowlist_price_micronoid
    else v_drop.mint_price_micronoid
  end;

  return query select v_res_id, v_selected, v_expires_at, v_ask;
end;
$$;

revoke all on function public.reserve_drop_editions(text, text, integer[], integer, integer, timestamptz) from public, anon, authenticated;
grant execute on function public.reserve_drop_editions(text, text, integer[], integer, integer, timestamptz) to service_role;
