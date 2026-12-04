alter table public.retirada_overdue_events
  add column if not exists counts_in_indicator boolean not null default true,
  add column if not exists indicator_exclusion_reason text;
