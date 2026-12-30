-- Additive migration: enforce allowlist_start_at < end_at whenever both are non-null.
-- Covers the case where start_at is null (which drops_valid_allowlist_window does not constrain).

alter table public.drops
  drop constraint if exists drops_valid_allowlist_end_window;

alter table public.drops
  add constraint drops_valid_allowlist_end_window check (
    allowlist_start_at is null
    or end_at is null
    or allowlist_start_at < end_at
  );
