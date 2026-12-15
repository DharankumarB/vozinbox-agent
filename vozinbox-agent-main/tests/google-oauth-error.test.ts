import { describe, expect, it } from 'vitest';
import {
  classifyGoogleOAuthError,
  googleOAuthErrorMessage,
} from '@/lib/auth/google-oauth-error';

describe('Google OAuth error classification', () => {
  it.each([
    [{ error: 'access_denied' }, 'access_denied'],
    [{ code: 'redirect_uri_mismatch' }, 'redirect_uri_mismatch'],
    [{ code: 'invalid_client' }, 'invalid_client'],
    [{ description: 'Unsupported provider: provider is not enabled' }, 'provider_not_enabled'],
    [{ error: 'server_error', code: 'unexpected_failure', description: 'Unable to exchange external code' }, 'provider_code_exchange_failed'],
    [{ code: 'missing_environment_variables' }, 'missing_environment_variables'],
    [{ code: 'invalid_callback' }, 'invalid_callback'],
    [{ description: 'exchange code for session failed' }, 'session_creation_failed'],
  ] as const)('maps provider error %# to a safe category', (input, expected) => {
    expect(classifyGoogleOAuthError(input)).toBe(expected);
  });

  it('does not expose provider details or authorization codes in the user-facing message', () => {
    const secretDetail = 'Unable to exchange external code: 4/0A-secret-auth-code';
    const message = googleOAuthErrorMessage(
      classifyGoogleOAuthError({ code: 'unexpected_failure', description: secretDetail }),
    );

    expect(message).toContain('client ID and secret');
    expect(message).not.toContain('4/0A-secret-auth-code');
    expect(message).not.toContain(secretDetail);
  });

  it('uses the generic message for an unrecognized provider response', () => {
    expect(googleOAuthErrorMessage(classifyGoogleOAuthError({ description: 'opaque provider response' })))
      .toBe('Google sign-in could not be completed. Please try again.');
  });
});
