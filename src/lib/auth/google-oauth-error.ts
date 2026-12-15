export type GoogleOAuthErrorCode =
  | 'access_denied'
  | 'redirect_uri_mismatch'
  | 'invalid_client'
  | 'provider_not_enabled'
  | 'invalid_callback'
  | 'missing_environment_variables'
  | 'session_creation_failed'
  | 'provider_code_exchange_failed'
  | 'unknown';

export interface GoogleOAuthErrorInput {
  error?: string | null;
  code?: string | null;
  description?: string | null;
}

const MESSAGES: Record<GoogleOAuthErrorCode, string> = {
  access_denied: 'Google sign-in was cancelled. Try again when you are ready.',
  redirect_uri_mismatch:
    'Google rejected the sign-in callback URL. The administrator must add the exact Supabase callback URL to the Google OAuth client.',
  invalid_client:
    'Google rejected the OAuth client credentials. Verify that Supabase has the matching Google client ID and secret.',
  provider_not_enabled:
    'Google sign-in is not enabled for this Supabase project. The administrator must enable the Google provider.',
  invalid_callback: 'Google returned an incomplete sign-in response. Restart sign-in and try again.',
  missing_environment_variables:
    'Authentication is not configured for this deployment. Contact the VozInbox administrator.',
  session_creation_failed:
    'Google sign-in completed, but VozInbox could not create your session. Try again.',
  provider_code_exchange_failed:
    'Google sign-in reached Supabase, but Supabase could not exchange the authorization code. Verify that the Google client ID and secret belong to the same OAuth client and that its Supabase callback URL is authorized.',
  unknown: 'Google sign-in could not be completed. Please try again.',
};

const KNOWN_CODES = new Set<GoogleOAuthErrorCode>(Object.keys(MESSAGES) as GoogleOAuthErrorCode[]);

export function googleOAuthErrorMessage(code: string | null | undefined): string {
  if (code && KNOWN_CODES.has(code as GoogleOAuthErrorCode)) {
    return MESSAGES[code as GoogleOAuthErrorCode];
  }
  return 'Google sign-in could not be completed. Please try again.';
}

export function classifyGoogleOAuthError(input: GoogleOAuthErrorInput): GoogleOAuthErrorCode {
  const code = (input.code ?? '').toLowerCase();
  const error = (input.error ?? '').toLowerCase();
  const description = (input.description ?? '').toLowerCase();
  const detail = `${code} ${error} ${description}`;

  if (/access_denied|user_cancelled|user canceled/.test(detail)) return 'access_denied';
  if (/redirect_uri_mismatch|redirect uri mismatch/.test(detail)) return 'redirect_uri_mismatch';
  if (/\binvalid_client\b|invalid client|invalid_client_secret/.test(detail)) return 'invalid_client';
  if (/provider[_ -]?(disabled|not[_ -]?enabled)|provider is not enabled|unsupported provider/.test(detail)) {
    return 'provider_not_enabled';
  }
  if (/missing_environment_variables|missing (supabase|authentication) configuration/.test(detail)) {
    return 'missing_environment_variables';
  }
  if (/invalid_callback|missing authorization code|incomplete callback/.test(detail)) {
    return 'invalid_callback';
  }
  if (/unable to exchange external code|external code|provider code exchange|unexpected_failure/.test(detail)) {
    return 'provider_code_exchange_failed';
  }
  if (/session|exchange code for session/.test(detail)) return 'session_creation_failed';

  return 'unknown';
}
