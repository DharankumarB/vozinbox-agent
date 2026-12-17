import { NextResponse } from 'next/server';
import { analysisQueueLimits, cronSecret } from '@/lib/env';
import { AppError, toAppError } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { getStore } from '@/lib/store';
import { processAnalysisQueue } from '@/lib/services/agent';

export async function GET(request: Request): Promise<NextResponse> {
  const startedAt = Date.now();
  const startedIso = new Date(startedAt).toISOString();
  try {
    const secret = cronSecret();
    const provided = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    if (!secret || provided !== secret) throw new AppError('FORBIDDEN', { message: 'Invalid cron secret' });

    const store = await getStore();
    const result = await processAnalysisQueue(store, analysisQueueLimits());
    const finishedAt = new Date();
    const nextScheduledExecution = nextMinute();
    const execution = { ...result, durationMs: Date.now() - startedAt, nextScheduledExecution };
    await store.logBackgroundJob({
      worker: 'email-analysis', started_at: startedIso, finished_at: finishedAt.toISOString(),
      status: result.failed === 0 ? 'SUCCESS' : result.completed > 0 ? 'PARTIAL' : 'FAILED',
      duration_ms: execution.durationMs, accounts_processed: 0, emails_imported: 0,
      failed_accounts: [], next_scheduled_at: nextScheduledExecution,
    });
    logger.info('cron.analysis_completed', execution);
    return NextResponse.json({ ok: true, data: execution });
  } catch (error) {
    const appError = toAppError(error);
    logger.error('cron.analysis_failed', { code: appError.code, detail: appError.message, durationMs: Date.now() - startedAt });
    return NextResponse.json(appError.toResponse(), { status: appError.status });
  }
}

function nextMinute(): string {
  const next = new Date();
  next.setSeconds(0, 0);
  next.setMinutes(next.getMinutes() + 1);
  return next.toISOString();
}

export const runtime = 'nodejs';
export const maxDuration = 300;
