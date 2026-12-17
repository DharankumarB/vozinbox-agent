alter table public.email_accounts
  add column if not exists last_sync_attempt_at timestamptz,
  add column if not exists last_sync_failed_at timestamptz;

create table if not exists public.background_job_runs (
  id uuid primary key default gen_random_uuid(),
  worker text not null check (worker in ('gmail-sync','email-analysis')),
  started_at timestamptz not null,
  finished_at timestamptz not null,
  status text not null check (status in ('SUCCESS','PARTIAL','FAILED')),
  duration_ms integer not null check (duration_ms >= 0),
  accounts_processed integer not null default 0 check (accounts_processed >= 0),
  emails_imported integer not null default 0 check (emails_imported >= 0),
  failed_accounts jsonb not null default '[]'::jsonb,
  next_scheduled_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists background_job_runs_worker_created_idx
  on public.background_job_runs (worker, created_at desc);
alter table public.background_job_runs enable row level security;
alter table public.background_job_runs force row level security;
revoke all on public.background_job_runs from public, anon, authenticated;
grant all on public.background_job_runs to service_role;
