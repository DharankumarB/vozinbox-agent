import { jsonOk, withUser } from '@/lib/api';
import { getStore } from '@/lib/store';
import { analysisVersion } from '@/lib/env';
import { AppError } from '@/lib/errors';

/**
 * Re-analyse stored emails (e.g. after enabling an AI provider or changing the
 * confidence threshold). Bounded per request to keep the endpoint responsive.
 */
export const POST = withUser(
  async ({ auth }) => {
    const store = await getStore();
    const page = await store.listInbox({ userId: auth.id, limit: 10, sort: 'NEWEST' });

    if (page.items.length === 0) {
      throw new AppError('NOT_FOUND', {
        message: 'No emails to reprocess',
        userMessage: 'There are no stored emails to re-analyse yet.',
      });
    }

    for (const item of page.items) {
      await store.enqueueAnalysisJob(auth.id, item.email.id, analysisVersion(), true);
      await store.updateEmail(auth.id, item.email.id, { analysis_state: 'PENDING' });
    }

    return jsonOk({ queued: page.items.length, total: page.items.length });
  },
  { rateLimit: 'aiAnalysis' },
);

export const runtime = 'nodejs';
export const maxDuration = 120;
