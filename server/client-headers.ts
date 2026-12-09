/**
 * Request headers a client can write that the app would otherwise trust.
 *
 * Only Cloudflare's platform sets CF-Connecting-IP. Behind any other proxy
 * (this Node server is always behind one) a client writes it, and the login
 * rate limiter would key on a value the attacker chooses: one new bucket per
 * guess. The Node entry drops these before the app sees the request.
 */
const CLIENT_CONTROLLED = new Set(['cf-connecting-ip'])

export function isClientControlledHeader(name: string): boolean {
  return CLIENT_CONTROLLED.has(name.toLowerCase())
}
