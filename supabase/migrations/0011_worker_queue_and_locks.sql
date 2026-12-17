create table if not exists public.email_analysis_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  email_id uuid not null references public.emails (id) on delete cascade,
  analysis_version text not null,
  status text not null default 'PENDING' check (status in ('PENDING','PROCESSING','COMPLETED','FAILED')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  last_error text,
  failure_fingerprint text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (email_id, analysis_version)
);
create index if not exists email_analysis_jobs_claim_idx
  on public.email_analysis_jobs (next_attempt_at, created_at)
  where status in ('PENDING','PROCESSING');
alter table public.email_analysis_jobs enable row level security;
alter table public.email_analysis_jobs force row level security;
drop policy if exists email_analysis_jobs_select_own on public.email_analysis_jobs;
create policy email_analysis_jobs_select_own on public.email_analysis_jobs
  for select to authenticated using (user_id = (select auth.uid()));

create table if not exists public.account_sync_locks (
  account_id uuid primary key references public.email_accounts (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  lock_token text not null,
  expires_at timestamptz not null,
  updated_at timestamptz not null default now()
);
alter table public.account_sync_locks enable row level security;
alter table public.account_sync_locks force row level security;

create or replace function public.acquire_account_sync_lock(
  p_account_id uuid, p_user_id uuid, p_lock_token text, p_lease_seconds integer
) returns boolean language plpgsql security definer set search_path = '' as $$
declare acquired boolean;
begin
  insert into public.account_sync_locks(account_id,user_id,lock_token,expires_at)
  select p_account_id,p_user_id,p_lock_token,now()+make_interval(secs => greatest(30,least(p_lease_seconds,900)))
  where exists(select 1 from public.email_accounts a where a.id=p_account_id and a.user_id=p_user_id and a.status='CONNECTED')
  on conflict(account_id) do update set user_id=excluded.user_id, lock_token=excluded.lock_token,
    expires_at=excluded.expires_at, updated_at=now()
    where public.account_sync_locks.expires_at < now()
  returning true into acquired;
  return coalesce(acquired,false);
end $$;

create or replace function public.release_account_sync_lock(p_account_id uuid,p_lock_token text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare released boolean;
begin
  delete from public.account_sync_locks where account_id=p_account_id and lock_token=p_lock_token returning true into released;
  return coalesce(released,false);
end $$;

create or replace function public.enqueue_email_analysis_job(
  p_user_id uuid,p_email_id uuid,p_analysis_version text,p_retry_failed boolean default false
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists(select 1 from public.emails where id=p_email_id and user_id=p_user_id) then
    raise exception 'email does not belong to user';
  end if;
  insert into public.email_analysis_jobs(user_id,email_id,analysis_version)
  values(p_user_id,p_email_id,p_analysis_version)
  on conflict(email_id,analysis_version) do update set status='PENDING',attempts=0,next_attempt_at=now(),
    lease_owner=null,lease_expires_at=null,last_error=null,updated_at=now()
    where p_retry_failed and public.email_analysis_jobs.status in ('FAILED','COMPLETED');
end $$;

create or replace function public.claim_email_analysis_jobs(p_worker_token text,p_limit integer,p_lease_seconds integer,p_config_fingerprint text default null)
returns table(id uuid,user_id uuid,email_id uuid,analysis_version text,attempts integer)
language plpgsql security definer set search_path = '' as $$
begin
  if p_config_fingerprint is not null then
    update public.email_analysis_jobs set status='PENDING',attempts=0,next_attempt_at=now(),lease_owner=null,
      lease_expires_at=null,last_error=null,failure_fingerprint=null,updated_at=now()
    where status='FAILED' and (last_error like '%AI_AUTH_FAILED%' or last_error like '%AI_ACCESS_DENIED%')
      and failure_fingerprint is distinct from p_config_fingerprint;
  end if;
  update public.email_analysis_jobs set status='FAILED',lease_owner=null,lease_expires_at=null,
    last_error=coalesce(last_error,'Worker lease expired after maximum attempts.'),updated_at=now()
  where status='PROCESSING' and lease_expires_at < now() and attempts >= 8;
  return query
  with candidates as (
    select j.id from public.email_analysis_jobs j
    where j.attempts < 8 and j.next_attempt_at <= now()
      and (j.status='PENDING' or (j.status='PROCESSING' and j.lease_expires_at < now()))
    order by j.next_attempt_at,j.created_at
    for update skip locked limit greatest(1,least(p_limit,50))
  ), claimed as (
    update public.email_analysis_jobs j set status='PROCESSING',attempts=j.attempts+1,
      lease_owner=p_worker_token,lease_expires_at=now()+make_interval(secs => greatest(30,least(p_lease_seconds,900))),updated_at=now()
    from candidates c where j.id=c.id
    returning j.id,j.user_id,j.email_id,j.analysis_version,j.attempts
  ) select * from claimed;
end $$;

create or replace function public.settle_email_analysis_job(
  p_job_id uuid,p_worker_token text,p_retry_at timestamptz,p_error text,p_permanent boolean,p_config_fingerprint text default null
) returns boolean language plpgsql security definer set search_path = '' as $$
declare changed boolean;
begin
  update public.email_analysis_jobs set
    status=case when p_error is null then 'COMPLETED' when p_permanent or attempts>=8 then 'FAILED' else 'PENDING' end,
    next_attempt_at=coalesce(p_retry_at,now()),last_error=left(p_error,2000),
    failure_fingerprint=case when p_permanent then p_config_fingerprint else null end,
    lease_owner=null,lease_expires_at=null,updated_at=now()
  where id=p_job_id and status='PROCESSING' and lease_owner=p_worker_token returning true into changed;
  return coalesce(changed,false);
end $$;

revoke all on function public.acquire_account_sync_lock(uuid,uuid,text,integer) from public,anon,authenticated;
revoke all on function public.release_account_sync_lock(uuid,text) from public,anon,authenticated;
revoke all on function public.enqueue_email_analysis_job(uuid,uuid,text,boolean) from public,anon,authenticated;
revoke all on function public.claim_email_analysis_jobs(text,integer,integer,text) from public,anon,authenticated;
revoke all on function public.settle_email_analysis_job(uuid,text,timestamptz,text,boolean,text) from public,anon,authenticated;
grant execute on function public.acquire_account_sync_lock(uuid,uuid,text,integer) to service_role;
grant execute on function public.release_account_sync_lock(uuid,text) to service_role;
grant execute on function public.enqueue_email_analysis_job(uuid,uuid,text,boolean) to service_role;
grant execute on function public.claim_email_analysis_jobs(text,integer,integer,text) to service_role;
grant execute on function public.settle_email_analysis_job(uuid,text,timestamptz,text,boolean,text) to service_role;
