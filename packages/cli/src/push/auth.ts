// Credentials (start.md → User token): the app secret for server calls, an HS256 user token for clients.

import { createHmac, timingSafeEqual } from 'node:crypto'

import { isJsonObject, parseJson } from './json.ts'
import type { Json, JsonObject } from './json.ts'

const MAX_LIFETIME_SECONDS = 24 * 60 * 60

export type TokenResult =
  | { readonly ok: true; readonly userId: string }
  | { readonly ok: false; readonly reason: string }

function decodeJson(part: string): Json | undefined {
  try {
    return parseJson(Buffer.from(part, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
}

export function bearer(authorization: string | undefined): string {
  return authorization?.startsWith('Bearer ') === true
    ? authorization.slice('Bearer '.length)
    : ''
}

export function secretMatches(given: string, secret: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(secret)
  return a.length === b.length && timingSafeEqual(a, b)
}

function tokenPart(value: JsonObject) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

// A user token as the SDKs sign it, for the REPL's /token: one hour.
export function signUserToken(
  userId: string,
  appId: string,
  secret: string,
): string {
  const iat = Math.floor(Date.now() / 1000)
  const unsigned = `${tokenPart({ alg: 'HS256', typ: 'JWT' })}.${tokenPart({ sub: userId, app: appId, iat, exp: iat + 3600 })}`
  const signature = createHmac('sha256', secret)
    .update(unsigned)
    .digest('base64url')
  return `${unsigned}.${signature}`
}

// start.md → User token: HS256 signed with the app secret; sub 1–128 characters, app the app id, exp in the
// future and at most 24 hours away.
export function verifyUserToken(
  token: string,
  appId: string,
  secret: string,
): TokenResult {
  const [header, payload, signature, extra] = token.split('.')
  if (
    header === undefined ||
    payload === undefined ||
    signature === undefined ||
    extra !== undefined
  ) {
    return { ok: false, reason: 'malformed' }
  }
  const head = decodeJson(header)
  if (!isJsonObject(head) || head.alg !== 'HS256') {
    return { ok: false, reason: 'malformed' }
  }
  const expected = createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest()
  const given = Buffer.from(signature, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'signature' }
  }
  const claims = decodeJson(payload)
  if (
    !isJsonObject(claims) ||
    typeof claims.sub !== 'string' ||
    claims.sub.length < 1 ||
    claims.sub.length > 128 ||
    typeof claims.app !== 'string' ||
    !Number.isInteger(claims.iat) ||
    !Number.isInteger(claims.exp)
  ) {
    return { ok: false, reason: 'malformed' }
  }
  const now = Math.floor(Date.now() / 1000)
  const exp = Number(claims.exp)
  if (claims.app !== appId) {
    return { ok: false, reason: 'app' }
  }
  if (exp <= now) {
    return { ok: false, reason: 'expired' }
  }
  if (exp - now > MAX_LIFETIME_SECONDS) {
    return { ok: false, reason: 'lifetime' }
  }
  return { ok: true, userId: claims.sub }
}
