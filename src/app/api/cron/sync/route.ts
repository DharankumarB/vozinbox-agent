import { NextResponse } from 'next/server';
import { cronSecret } from '@/lib/env';
import { AppError, toAppError } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { getStore } from '@/lib/store';
import { syncUserAccounts } from '@/lib/services/agent';

/**
 * Optional background sync endpoint (§26).
 *
 * Protected by CRON_SECRET and intended to be called by a scheduler. Accounts
 * accounts are considered on each five-minute scheduler tick. The per-user
 * interval remains available as a preference for deployments with slower jobs.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const startedAt = Date.now();
  const startedIso = new Date(startedAt).toISOString();
  try {
    const secret = cronSecret();
    const provided = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');

    if (!secret || provided !== secret) {
      throw new AppError('FORBIDDEN', { message: 'Invalid cron secret' });
    }

    const store = await getStore();
    const dueUsers = await findDueUsers(store);
    const results: Array<{ userId: string; summaries: unknown }> = [];
    const failedUsers: string[] = [];

    for (const userId of dueUsers) {
      try {
        const profile = await store.getProfile(userId);
        const summaries = await syncUserAccounts({ store, userId, timezone: profile?.timezone ?? 'Asia/Kolkata' });
        if (summaries.some((summary) => summary.status === 'FAILED' || summary.status === 'PARTIAL')) failedUsers.push(userId);
        results.push({ userId, summaries });
      } catch (error) {
        failedUsers.push(userId);
        logger.error('cron.sync_user_failed', { userId, detail: toAppError(error).message });
      }
    }

    const summaries = results.flatMap((result) => result.summaries as Array<{ accountId: string; status: string; fetched: number; created: number }>);
    const failedAccounts = summaries.filter((summary) => summary.status === 'FAILED' || summary.status === 'PARTIAL').map((summary) => summary.accountId);
    const completedAt = new Date();
    const data = {
      processedUsers: results.length,
      accountsProcessed: summaries.length,
      emailsImported: summaries.reduce((count, summary) => count + summary.created, 0),
      failedAccounts,
      failedUsers,
      lastSuccessfulSync: summaries.some((summary) => summary.status === 'SUCCESS') ? completedAt.toISOString() : null,
      lastFailedSync: failedAccounts.length ? completedAt.toISOString() : null,
      durationMs: Date.now() - startedAt,
      nextScheduledExecution: nextFiveMinuteBoundary(completedAt),
      results,
    };
    const runStatus = failedAccounts.length === 0 ? 'SUCCESS' : summaries.some((summary) => summary.status === 'SUCCESS') ? 'PARTIAL' : 'FAILED';
    await store.logBackgroundJob({
      worker: 'gmail-sync', started_at: startedIso, finished_at: completedAt.toISOString(), status: runStatus,
      duration_ms: data.durationMs, accounts_processed: data.accountsProcessed, emails_imported: data.emailsImported,
      failed_accounts: failedAccounts, next_scheduled_at: data.nextScheduledExecution,
    });
    logger.info('cron.sync_completed', { ...data, results: undefined });
    return NextResponse.json({ ok: true, data });
  } catch (error) {
    const appError = toAppError(error);
    logger.warn('cron.sync_failed', { code: appError.code, detail: appError.message, durationMs: Date.now() - startedAt });
    return NextResponse.json(appError.toResponse(), { status: appError.status });
  }
}

function nextFiveMinuteBoundary(from: Date): string {
  const next = new Date(from);
  next.setSeconds(0, 0);
  next.setMinutes(Math.floor(next.getMinutes() / 5) * 5 + 5);
  return next.toISOString();
}

/**
 * Accounts whose last sync is older than their configured interval.
 * Implemented with a bounded scan so a single cron tick stays predictable.
 */
async function findDueUsers(store: Awaited<ReturnType<typeof getStore>>): Promise<string[]> {
  const now = Date.now();
  const due: string[] = [];

  // The store API is user-scoped by design; cron therefore walks a bounded set of
  // known accounts. `listAccounts` for a user is cheap, so we use the profile
  // table via a dedicated helper when available, otherwise fall back to skipping.
  const candidateUserIds = await store.listCronCandidates(100);
  for (const userId of candidateUserIds) {
    const accounts = await store.listAccounts(userId);
    // The deployment cron runs every five minutes; never inherit the old
    // fifteen-minute default from accounts created before the scheduler existed.
    const intervalMs = 5 * 60_000;
    const isDue = accounts.some((account) => {
      if (account.status !== 'CONNECTED') return false;
      if (!account.last_sync_at) return true;
      return now - Date.parse(account.last_sync_at) >= intervalMs;
    });
    if (isDue) due.push(userId);
  }

  return due;
}

export const runtime = 'nodejs';
export const maxDuration = 300;
