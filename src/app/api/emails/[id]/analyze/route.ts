import { jsonOk, withUser } from '@/lib/api';
import { getStore } from '@/lib/store';
import { analysisVersion } from '@/lib/env';
import { AppError } from '@/lib/errors';

export const POST = withUser<{ id: string }>(
  async ({ auth, params }) => {
    const store = await getStore();
    const email = await store.getEmail(auth.id, params.id);
    if (!email) throw new AppError('NOT_FOUND', { message: 'Email not found' });
    await store.enqueueAnalysisJob(auth.id, email.id, analysisVersion(), true);
    await store.updateEmail(auth.id, email.id, { analysis_state: 'PENDING' });
    return jsonOk({ status: 'PENDING' });
  },
  { rateLimit: 'aiAnalysis' },
);

export const runtime = 'nodejs';
export const maxDuration = 60;
