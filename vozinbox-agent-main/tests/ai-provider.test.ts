import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatCompletion } from '@/lib/ai/provider';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('AI structured output mode', () => {
  it('honors an explicit JSON-object request when provider configuration defaults to auto', async () => {
    vi.stubEnv('AI_API_KEY', 'test-key');
    vi.stubEnv('AI_BASE_URL', 'https://provider.example/v1');
    vi.stubEnv('AI_STRUCTURED_OUTPUT_MODE', 'auto');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        model: 'test-model',
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await createChatCompletion({
      operation: 'json-test',
      messages: [{ role: 'user', content: 'Return JSON.' }],
      responseFormat: { type: 'json_object' },
    });
    const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      response_format?: { type?: string };
    };
    expect(request.response_format).toEqual({ type: 'json_object' });
  });

  it('does not expose provider error details in server logs or thrown errors', async () => {
    vi.stubEnv('AI_API_KEY', 'test-key');
    vi.stubEnv('AI_BASE_URL', 'https://provider.example/v1');
    const privateProviderDetail = 'private-provider-response-marker';
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: privateProviderDetail }), { status: 500 }),
    );
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      createChatCompletion({
        operation: 'error-test',
        messages: [{ role: 'user', content: 'Return a result.' }],
      }),
    ).rejects.toMatchObject({
      message: 'AI provider request failed with HTTP 500',
      userMessage: 'The AI provider is unavailable or could not complete the request. Please try again.',
    });

    expect(errorLog.mock.calls.flat().join(' ')).not.toContain(privateProviderDetail);
  });

  it('reports the missing server-side provider key clearly', async () => {
    vi.stubEnv('AI_API_KEY', '');

    await expect(
      createChatCompletion({ messages: [{ role: 'user', content: 'Return a result.' }] }),
    ).rejects.toMatchObject({
      code: 'AI_UNAVAILABLE',
      userMessage: 'AI summaries are unavailable because AI_API_KEY is not configured on the server.',
    });
  });
});
