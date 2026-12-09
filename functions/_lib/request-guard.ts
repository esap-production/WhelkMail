import { tokenKeyProblem } from '../../shared/token-key'
import { readCookie, verifySession } from './crypto'
import type { Env } from './env'
import { fail } from './http'

/**
 * Shared authentication, origin and header policy for every runtime.
 *
 * Pages uses its file-based middleware (`functions/api/_middleware.ts`) and the
 * Workers/Node entries call `server/app.ts`; both delegate here so a security
 * fix cannot land in one runtime and be forgotten in the other.
 */

export const PUBLIC_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/2fa',
  '/api/health',
  '/api/cron/notifications',
])

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; worker-src 'self'; manifest-src 'self'",
}

/**
 * A 503 when `TOKEN_ENC_KEY` is missing or malformed, or null when it is usable.
 *
 * Workers and Pages have no startup hook, so — like the password policy — this
 * has to be enforced on the request path. Health stays reachable for monitoring.
 */
export function tokenKeyGuard(env: Env, pathname: string): Response | null {
  if (pathname === '/api/health') {
    return null
  }
  const problem = tokenKeyProblem(env.TOKEN_ENC_KEY)
  if (!problem) {
    return null
  }
  return fail(
    'WhelkMail is not configured: TOKEN_ENC_KEY is missing or invalid',
    503,
    problem,
    'token_key_invalid',
  )
}

export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    // A handler that set its own (stricter) policy keeps it: attachments are
    // served with a sandboxed `default-src 'none'`.
    if (name === 'Content-Security-Policy' && headers.has(name)) {
      continue
    }
    headers.set(name, value)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * A 401 response when the request has no valid session, or null when it may
 * proceed. Public paths (login, 2FA, health, cron) are not session-gated.
 */
export async function sessionGuard(request: Request, env: Env): Promise<Response | null> {
  if (PUBLIC_PATHS.has(new URL(request.url).pathname)) {
    return null
  }
  const session = readCookie(request, 'mc_session')
  if (await verifySession(env, session)) {
    return null
  }
  return fail('Authentication required', 401, undefined, 'unauthorized')
}

const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Reject a mutating request whose `Origin` is foreign, and — for cookie
 * authenticated paths — one whose `Origin` is missing.
 *
 * `SameSite=Lax` already blocks a cross-site form POST, but a same-site sibling
 * origin can still send the cookie. Browsers always send `Origin` on a
 * cross-origin mutating request, so a missing header on an authenticated path
 * is anomalous and is rejected. Public endpoints (login, 2FA, cron) are exempt:
 * they carry no session cookie to ride, and the cron caller is not a browser.
 */
export function originGuard(request: Request): Response | null {
  if (READ_ONLY_METHODS.has(request.method)) {
    return null
  }
  const url = new URL(request.url)
  const origin = request.headers.get('Origin')
  if (origin) {
    if (origin !== url.origin) {
      return fail('Origin not allowed', 403, undefined, 'invalid_origin')
    }
    return null
  }
  if (PUBLIC_PATHS.has(url.pathname)) {
    return null
  }
  return fail('Origin required', 403, undefined, 'missing_origin')
}
