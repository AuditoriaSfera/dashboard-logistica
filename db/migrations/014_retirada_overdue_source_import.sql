alter table public.retirada_overdue_events
  add column if not exists source_imported_at timestamptz;

-- Recupera o horário de importação para eventos gravados antes desta coluna,
-- associando o instante em que o evento foi criado à apuração daquele dia.
update public.retirada_overdue_events as events
set source_imported_at = runs.source_imported_at
from public.retirada_overdue_daily_runs as runs
where events.source_imported_at is null
  and runs.overdue_date = (events.created_at at time zone 'America/Sao_Paulo')::date;
