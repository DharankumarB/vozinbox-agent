import { NextResponse } from 'next/server';
import { createServerSupabase } from '@/lib/supabase/server';
import { logger } from '@/lib/logger';
import {
  classifyGoogleOAuthError,
  type GoogleOAuthErrorCode,
} from '@/lib/auth/google-oauth-error';

function safeNextPath(value: string | null, origin: string): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return '/dashboard';
  }

  try {
    const target = new URL(value, origin);
    if (target.origin !== origin) return '/dashboard';
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return '/dashboard';
  }
}

export async function GET(request: Request): Promise<NextResponse> {
  const url = new URL(request.url);
  const target = safeNextPath(url.searchParams.get('next'), url.origin);
  const code = url.searchParams.get('code');
  const providerError = url.searchParams.get('error');

  if (providerError) {
    const errorCode = classifyGoogleOAuthError({
      error: providerError,
      code: url.searchParams.get('error_code'),
      description: url.searchParams.get('error_description'),
    });
    if (errorCode !== 'access_denied') {
      logger.warn('auth.google_oauth_provider_error', { errorCode });
    }
    return redirectToLogin(url.origin, errorCode);
  }

  if (!code) return redirectToLogin(url.origin, 'invalid_callback');

  try {
    const supabase = await createServerSupabase();
    if (!supabase) {
      logger.error('auth.google_oauth_unavailable', { errorCode: 'missing_environment_variables' });
      return redirectToLogin(url.origin, 'missing_environment_variables');
    }

    const { data, error } = await supabase.auth.exchangeCodeForSession(code);
    if (error) {
      const classified = classifyGoogleOAuthError({ code: error.code, description: error.message });
      const errorCode =
        classified === 'unknown' ? 'session_creation_failed' : classified;
      logger.warn('auth.google_oauth_exchange_failed', { errorCode });
      return redirectToLogin(url.origin, errorCode);
    }

    if (!data.session) {
      logger.error('auth.google_oauth_session_missing', {
        errorCode: 'session_creation_failed',
      });
      return redirectToLogin(url.origin, 'session_creation_failed');
    }

    return NextResponse.redirect(new URL(target, url.origin));
  } catch {
    logger.error('auth.google_oauth_callback_failed', {
      errorCode: 'session_creation_failed',
    });
    return redirectToLogin(url.origin, 'session_creation_failed');
  }
}

function redirectToLogin(origin: string, errorCode: GoogleOAuthErrorCode): NextResponse {
  const loginUrl = new URL('/login', origin);
  loginUrl.searchParams.set('oauthError', errorCode);
  return NextResponse.redirect(loginUrl);
}
