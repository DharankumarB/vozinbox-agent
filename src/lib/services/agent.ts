import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { agentLimits, analysisVersion, aiConfig } from '@/lib/env';
import { isAIConfigured } from '@/lib/ai/provider';
import { AppError, isAppError, toAppError } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { runEmailPipeline, type PipelineResult } from '@/lib/ai/pipeline';
import { getAccessToken } from '@/lib/integrations/accounts';
import { getGmailProfile, getMessage, listHistory, listMessageIds } from '@/lib/integrations/gmail';
import type { Email, EmailAccount, ThreadState, UserPreferences } from '@/lib/types/database';
import type { Store } from '@/lib/store/types';

/**
 * Sync + analysis orchestration (§21, §26, §32).
 *
 * Incremental by construction: Gmail's history cursor is the primary path, with
 * a date-bounded fallback when the cursor expires. Each message is written once
 * (unique `user_id + provider + provider_message_id`) and analysed once.
 */

export interface SyncSummary {
  accountId: string;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED' | 'SKIPPED';
  fetched: number;
  created: number;
  analyzed: number;
  taskSuggestions: number;
  notifications: number;
  changes: number;
  message: string;
  failures: Array<{ providerMessageId: string; reason: string }>;
}

const MAX_FAILURES_REPORTED = 5;

export async function syncAccount(input: {
  store: Store;
  userId: string;
  account: EmailAccount;
  timezone: string;
  preferences: UserPreferences;
  limit?: number;
}): Promise<SyncSummary> {
  const { store, userId, account, preferences } = input;
  const limits = agentLimits();
  const limit = Math.min(input.limit ?? limits.maxEmailsPerSync, 100);

  const summary: SyncSummary = {
    accountId: account.id,
    status: 'SUCCESS',
    fetched: 0,
    created: 0,
    analyzed: 0,
    taskSuggestions: 0,
    notifications: 0,
    changes: 0,
    message: '',
    failures: [],
  };

  if (account.status === 'DISCONNECTED' || account.status === 'REVOKED') {
    summary.status = 'SKIPPED';
    summary.message = 'Mailbox is disconnected.';
    return summary;
  }

  await store.logAgentAction({
    user_id: userId,
    run_id: null,
    action_type: 'SYNC_STARTED',
    title: 'Inbox sync started',
    detail: account.email_address,
    tool_name: null,
    email_id: null,
    task_id: null,
    notification_id: null,
    severity: 'info',
    payload: { accountId: account.id, incremental: Boolean(account.last_history_id) },
  });

  const syncLockToken = randomUUID();
  const hasSyncLock = await store.acquireAccountSyncLock(account.id, userId, syncLockToken, 360);
  if (!hasSyncLock) {
    summary.status = 'SKIPPED';
    summary.message = 'Another synchronization is already running for this account.';
    return summary;
  }

  try {
    const accessToken = await getAccessToken(store, userId, account);

    // ── 1. Which message ids are new? ────────────────────────────────────────
    let messageIds: string[] = [];
    let changedMessageIds: string[] = [];
    let nextHistoryId: string | null = account.last_history_id;
    let nextSyncCursor: Record<string, unknown> = {};
    const cursor = account.sync_cursor ?? {};
    let retrySyncCursor: Record<string, unknown> = { ...cursor };
    let initialHistoryId = typeof cursor.initial_history_id === 'string' ? cursor.initial_history_id : null;

    if (account.last_history_id) {
      const historyStartId = typeof cursor.history_start_id === 'string' ? cursor.history_start_id : account.last_history_id;
      const historyPageToken = typeof cursor.history_page_token === 'string' ? cursor.history_page_token : undefined;
      const history = await listHistory(accessToken, historyStartId, limit, historyPageToken);
      if (history.expired) {
        const profile = await getGmailProfile(accessToken);
        initialHistoryId = profile.historyId;
        const after = account.last_sync_at
          ? Math.floor(Date.parse(account.last_sync_at) / 1000) - 300
          : Math.floor(Date.now() / 1000) - 14 * 86_400;
        retrySyncCursor = { initial_history_id: initialHistoryId, initial_sync_after: after };
        const listed = await listMessageIds(accessToken, { query: `after:${after} -in:chats`, maxResults: limit });
        messageIds = listed.messages.map((message) => message.id);
        nextHistoryId = null;
        if (listed.nextPageToken) nextSyncCursor = { initial_history_id: initialHistoryId, initial_sync_after: after, initial_sync_page_token: listed.nextPageToken };
        else nextHistoryId = initialHistoryId;
      } else {
        messageIds = history.newMessageIds;
        changedMessageIds = history.changedMessageIds;
        if (history.nextPageToken) {
          nextHistoryId = account.last_history_id;
          nextSyncCursor = { history_start_id: historyStartId, history_page_token: history.nextPageToken };
        } else {
          nextHistoryId = history.historyId ?? account.last_history_id;
        }
      }
    } else {
      const after = typeof cursor.initial_sync_after === 'number'
        ? cursor.initial_sync_after
        : account.last_sync_at
          ? Math.floor(Date.parse(account.last_sync_at) / 1000) - 300
          : Math.floor(Date.now() / 1000) - 14 * 86_400;
      initialHistoryId ??= (typeof cursor.initial_history_id === 'string' ? cursor.initial_history_id : null)
        ?? (await getGmailProfile(accessToken)).historyId;
      retrySyncCursor = { initial_history_id: initialHistoryId, initial_sync_after: after };
      const listed = await listMessageIds(accessToken, {
        query: `after:${after} -in:chats`,
        maxResults: limit,
        pageToken: typeof cursor.initial_sync_page_token === 'string' ? cursor.initial_sync_page_token : undefined,
      });
      messageIds = listed.messages.map((message) => message.id);
      nextHistoryId = listed.nextPageToken ? null : initialHistoryId;
      if (listed.nextPageToken) {
        nextSyncCursor = { initial_history_id: initialHistoryId, initial_sync_after: after, initial_sync_page_token: listed.nextPageToken };
      }
    }

    messageIds = [...new Set([...messageIds, ...changedMessageIds])];
    summary.fetched = messageIds.length;

    // ── 2. Fetch, normalise and store ────────────────────────────────────────
    const touchedThreadIds = new Set<string>();
    for (const messageId of messageIds) {
      try {
        const parsed = await getMessage(accessToken, messageId);

        const thread = await store.upsertThread({
          user_id: userId,
          account_id: account.id,
          provider: 'gmail',
          provider_thread_id: parsed.providerThreadId,
          subject: parsed.subject,
          participants: [
            { name: parsed.senderName, email: parsed.senderEmail },
            ...parsed.recipients,
          ],
          last_message_at: parsed.receivedAt,
          message_count: 1,
        });
        touchedThreadIds.add(thread.id);

        const existingEmail = await store.getEmailByProviderMessage(userId, 'gmail', parsed.providerMessageId);
        const email = await store.upsertEmail({
          user_id: userId,
          account_id: account.id,
          thread_id: thread.id,
          provider: 'gmail',
          provider_message_id: parsed.providerMessageId,
          provider_thread_id: parsed.providerThreadId,
          sender_name: parsed.senderName,
          sender_email: parsed.senderEmail,
          recipient: parsed.recipient,
          recipients: parsed.recipients,
          subject: parsed.subject,
          snippet: parsed.snippet,
          body_text: parsed.bodyText,
          body_html: parsed.bodyHtml,
          received_at: parsed.receivedAt,
          is_read: parsed.isRead,
          has_attachments: parsed.hasAttachments,
          attachments: parsed.attachments,
          labels: parsed.labels,
          headers: parsed.headers,
          size_estimate: parsed.sizeEstimate,
        });

        const alreadyAnalyzed = email.analysis_state === 'ANALYZED' && email.analyzed_at !== null;
        if (!alreadyAnalyzed && preferences.auto_analyze_new_emails) {
          await store.enqueueAnalysisJob(userId, email.id, analysisVersion());
        }
        if (!existingEmail) summary.created += 1;
      } catch (error) {
        const appError = toAppError(error, 'PROVIDER_ERROR');
        if (summary.failures.length < MAX_FAILURES_REPORTED) {
          summary.failures.push({ providerMessageId: messageId, reason: appError.userMessage });
        }
        logger.warn('sync.message_failed', {
          userId,
          accountId: account.id,
          messageId,
          code: appError.code,
        });
        summary.status = 'PARTIAL';
      }
    }

    // ── 3. Keep thread counters accurate ─────────────────────────────────────
    for (const threadId of touchedThreadIds) {
      try {
        const page = await store.listInbox({ userId, threadId, limit: 1, sort: 'NEWEST' });
        await store.updateThread(userId, threadId, {
          thread_state: (await store.getThread(userId, threadId))?.thread_state ?? {},
          changes_detected: (await store.getThread(userId, threadId))?.changes_detected ?? [],
          authoritative_email_id: (await store.getThread(userId, threadId))?.authoritative_email_id ?? null,
          message_count: page.total,
          last_message_at: page.items[0]?.email.received_at ?? null,
        });
      } catch (error) {
        logger.debug('sync.thread_counter_failed', { threadId, detail: toAppError(error).message });
      }
    }

    // ── 4. Analyse ───────────────────────────────────────────────────────────
    // ── 5. Persist sync state ────────────────────────────────────────────────
    // Keep the same page checkpoint on partial failure; retrying is safe because
    // message ids are upserted with a provider-level unique constraint.
    if (summary.failures.length > 0) {
      nextHistoryId = typeof retrySyncCursor.initial_history_id === 'string' ? null : account.last_history_id;
      nextSyncCursor = retrySyncCursor;
    }

    const syncCompletedAt = new Date().toISOString();
    await store.updateAccount(userId, account.id, {
      last_sync_at: summary.status === 'SUCCESS' ? syncCompletedAt : account.last_sync_at,
      last_sync_attempt_at: syncCompletedAt,
      last_sync_failed_at: summary.status === 'SUCCESS' ? account.last_sync_failed_at : syncCompletedAt,
      last_sync_status: summary.status,
      last_sync_error: summary.failures.length > 0 ? summary.failures.map((failure) => failure.reason).join('; ') : null,
      last_history_id: nextHistoryId,
      sync_cursor: nextSyncCursor,
      status: summary.status === 'FAILED' ? 'ERROR' : 'CONNECTED',
    });

    summary.message =
      summary.fetched === 0
        ? 'No new or changed messages.'
        : `${summary.fetched} message(s) synchronized; analysis queued separately.`;

    await store.logAgentAction({
      user_id: userId,
      run_id: null,
      action_type: 'SYNC_COMPLETED',
      title: 'Inbox sync completed',
      detail: summary.message,
      tool_name: null,
      email_id: null,
      task_id: null,
      notification_id: null,
      severity: summary.status === 'PARTIAL' ? 'warning' : 'info',
      payload: {
        accountId: account.id,
        fetched: summary.fetched,
        analysisQueued: summary.created,
        failures: summary.failures.length,
      },
    });

    logger.info('sync.completed', {
      userId,
      accountId: account.id,
      status: summary.status,
      fetched: summary.fetched,
      analysisQueued: summary.created,
      failures: summary.failures.length,
    });

    return summary;
  } catch (error) {
    const appError = toAppError(error, 'PROVIDER_ERROR');
    summary.status = 'FAILED';
    summary.message = appError.userMessage;

    await store.updateAccount(userId, account.id, {
      last_sync_attempt_at: new Date().toISOString(),
      last_sync_failed_at: new Date().toISOString(),
      last_sync_status: 'FAILED',
      last_sync_error: appError.message,
      status: appError.code === 'TOKEN_REVOKED' || appError.code === 'TOKEN_EXPIRED' ? 'ERROR' : account.status,
    });
    await store.logAgentAction({
      user_id: userId,
      run_id: null,
      action_type: 'SYNC_FAILED',
      title: 'Inbox sync failed',
      detail: appError.userMessage,
      tool_name: null,
      email_id: null,
      task_id: null,
      notification_id: null,
      severity: 'error',
      payload: { accountId: account.id, code: appError.code },
    });

    logger.error('sync.failed', { userId, accountId: account.id, code: appError.code, detail: appError.message });
    return summary;
  } finally {
    await store.releaseAccountSyncLock(account.id, syncLockToken);
  }
}

/** Load context and run the agent pipeline for one already-stored email. */
export async function analyzeStoredEmail(input: {
  store: Store;
  userId: string;
  email: Email;
  preferences: UserPreferences;
  timezone: string;
  trigger: 'SYNC' | 'MANUAL' | 'REPROCESS' | 'CRON';
}): Promise<PipelineResult> {
  const { store, userId, email, preferences, timezone } = input;

  let threadState: ThreadState | null = null;
  let priorAnalyses: Awaited<ReturnType<Store['listThreadPriorAnalyses']>> = [];

  if (email.thread_id) {
    const thread = await store.getThread(userId, email.thread_id);
    threadState = thread?.thread_state ?? null;
    priorAnalyses = await store.listThreadPriorAnalyses(userId, email.thread_id, email.id);
  }

  return runEmailPipeline({
    store,
    userId,
    email,
    preferences,
    timezone,
    trigger: input.trigger,
    threadState,
    priorAnalyses,
  });
}

/** Analyse one email by id (used by the email detail page and API). */
export async function analyzeEmailById(input: {
  store: Store;
  userId: string;
  emailId: string;
  timezone: string;
  force?: boolean;
}): Promise<PipelineResult> {
  const { store, userId, emailId } = input;
  const email = await store.getEmail(userId, emailId);
  if (!email) {
    throw new AppError('NOT_FOUND', { message: 'Email not found', userMessage: 'That email could not be found.' });
  }
  const preferences = await store.getPreferences(userId);

  if (!input.force) {
    const existing = await store.getAnalysis(userId, emailId);
    if (existing && email.analysis_state === 'ANALYZED') {
      return {
        runId: 'cached',
        status: existing.needs_review ? 'NEEDS_REVIEW' : 'COMPLETED',
        analysis: null,
        taskId: null,
        changes: [],
        notifications: 0,
        error: null,
      };
    }
  }

  return analyzeStoredEmail({
    store,
    userId,
    email,
    preferences,
    timezone: input.timezone,
    trigger: input.force ? 'REPROCESS' : 'MANUAL',
  });
}

/** Claim and run a bounded batch of analysis jobs. Claims are atomic in Postgres. */
export async function processAnalysisQueue(store: Store, options: { limit?: number; concurrency?: number } = {}) {
  const workerToken = randomUUID();
  const config = aiConfig();
  const configFingerprint = config
    ? createHash('sha256').update(`${config.apiKey}\n${config.baseUrl}\n${config.model}\n${process.env.AGENT_ANALYSIS_CONFIG_VERSION ?? ''}`).digest('hex')
    : null;
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, 8));
  const maxJobs = Math.max(1, Math.min(options.limit ?? 12, 50));
  let claimed = 0;
  let completed = 0;
  let failed = 0;

  while (claimed < maxJobs) {
    const jobs = await store.claimAnalysisJobs(workerToken, Math.min(concurrency, maxJobs - claimed), 600, configFingerprint);
    if (jobs.length === 0) break;
    claimed += jobs.length;
    await Promise.all(jobs.map(async (job) => {
    try {
      const email = await store.getEmail(job.user_id, job.email_id);
      if (!email) {
        await store.settleAnalysisJob(job.id, workerToken, { retryAt: null, error: 'Email was deleted before analysis.', permanent: true });
        failed += 1;
        return;
      }
      const storedAnalysis = await store.getAnalysis(job.user_id, job.email_id);
      if (email.analysis_state === 'ANALYZED' && storedAnalysis?.analysis_version === job.analysis_version &&
        (storedAnalysis.analysis_source === 'AI_PROVIDER' || !isAIConfigured())) {
        await store.settleAnalysisJob(job.id, workerToken, { retryAt: null, error: null, permanent: false });
        completed += 1;
        return;
      }
      const preferences = await store.getPreferences(job.user_id);
      const profile = await store.getProfile(job.user_id);
      const result = await analyzeStoredEmail({ store, userId: job.user_id, email, preferences, timezone: profile?.timezone ?? 'Asia/Kolkata', trigger: 'CRON' });
      const degradedCode = result.analysis?.grounding_report.notes
        .map((note) => /AI analysis failed \(([^)]+)\)/.exec(note)?.[1])
        .find(Boolean);
      if (result.status === 'FAILED' || (isAIConfigured() && degradedCode)) {
        const error = result.error?.message ?? `AI provider analysis failed (${degradedCode ?? 'unknown error'}).`;
        const code = result.error?.code ?? degradedCode;
        const permanent = code === 'AI_AUTH_FAILED' || code === 'AI_ACCESS_DENIED' || /HTTP 401|invalid api key|invalid credentials/i.test(error);
        const retry = !permanent && job.attempts < 8;
        await store.settleAnalysisJob(job.id, workerToken, {
          retryAt: retry ? new Date(Date.now() + Math.min(60, 2 ** job.attempts) * 60_000).toISOString() : null,
          error,
          permanent,
          configFingerprint: permanent ? configFingerprint : null,
        });
        failed += 1;
      } else {
        await store.settleAnalysisJob(job.id, workerToken, { retryAt: null, error: null, permanent: false });
        completed += 1;
      }
    } catch (error) {
      const appError = toAppError(error, 'AI_FAILED');
      const permanent = appError.code === 'AI_AUTH_FAILED' || appError.code === 'AI_ACCESS_DENIED' || /HTTP 401|invalid api key|invalid credentials/i.test(appError.message);
      const retry = !permanent && job.attempts < 8;
      await store.settleAnalysisJob(job.id, workerToken, {
        retryAt: retry ? new Date(Date.now() + Math.min(60, 2 ** job.attempts) * 60_000).toISOString() : null,
        error: appError.message,
        permanent,
        configFingerprint: permanent ? configFingerprint : null,
      });
      failed += 1;
      logger.error('analysis.job_failed', { jobId: job.id, userId: job.user_id, emailId: job.email_id, code: appError.code });
    }
    }));
  }
  return { claimed, completed, failed };
}

/** Sync every connected account for a user. */
export async function syncUserAccounts(input: {
  store: Store;
  userId: string;
  timezone: string;
  accountId?: string;
  limit?: number;
}): Promise<SyncSummary[]> {
  const { store, userId, timezone } = input;
  const accounts = await store.listAccounts(userId);
  const targets = input.accountId
    ? accounts.filter((account) => account.id === input.accountId)
    : accounts.filter((account) => account.status !== 'DISCONNECTED');

  if (targets.length === 0) {
    throw new AppError('NOT_FOUND', {
      message: 'No connected accounts',
      userMessage: 'No mailbox is connected yet.',
    });
  }

  const preferences = await store.getPreferences(userId);
  const summaries: SyncSummary[] = [];

  for (const account of targets) {
    try {
      summaries.push(
        await syncAccount({ store, userId, account, timezone, preferences, limit: input.limit }),
      );
    } catch (error) {
      const appError = isAppError(error) ? error : toAppError(error);
      summaries.push({
        accountId: account.id,
        status: 'FAILED',
        fetched: 0,
        created: 0,
        analyzed: 0,
        taskSuggestions: 0,
        notifications: 0,
        changes: 0,
        message: appError.userMessage,
        failures: [],
      });
    }
  }

  return summaries;
}
