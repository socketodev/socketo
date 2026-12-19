// Server SDK for Socketo (start.md → User token, http-api.md, push-setup.md). No dependencies: fetch and WebCrypto,
// so it runs on Node 20+, Bun, Deno and Workers. Methods never throw: those with a response body
// resolve to { data, error }, those without (204) to { error }.

export interface PushClientOptions {
  readonly appId: string
  // Server credential; never ship it in a client.
  readonly appSecret: string
  readonly baseUrl?: string
}

export type Json =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json }

// A channel reaches its subscribers live only: no push.
export type Target =
  | { readonly userId: string }
  | { readonly topic: string }
  | { readonly channel: string }

export interface PublishEvent {
  readonly to: Target
  readonly event: string
  readonly data: { readonly [key: string]: Json }
  // Omit for a realtime-only event: it never falls back to push.
  // category picks action buttons the app registered (action-buttons.md).
  readonly push?: {
    readonly title: string
    readonly body: string
    readonly category?: string
  }
  readonly eventId?: string
}

// status is the HTTP status, or 0 when no response came (code 'network') or the SDK refused the
// call (code 'invalid_argument').
export interface PushError {
  readonly status: number
  // code and message of the first error; errors has them all (each validation issue, with its
  // path in the request).
  readonly code: string
  readonly message: string
  readonly errors: ReadonlyArray<ApiError>
  // Seconds, on 429 rate_limited; 429 quota_exceeded has none and is not retried (http-api.md → Errors).
  readonly retryAfter?: number
}

export interface ApiError {
  readonly code: string
  readonly message: string
  readonly path?: ReadonlyArray<string | number>
}

export type Result<T> =
  | { readonly data: T; readonly error: null }
  | { readonly data: null; readonly error: PushError }

// For calls whose endpoint returns no body (204).
export interface ErrorResult {
  readonly error: PushError | null
}

const DEFAULT_BASE_URL = 'https://api.socketo.dev'
// The server accepts tokens up to 24 hours ahead (start.md → User token).
const MAX_TOKEN_SECONDS = 24 * 60 * 60
const encoder = new TextEncoder()

function ok<T>(data: T): Result<T> {
  return { data, error: null }
}

function failed(error: PushError): Result<never> {
  return { data: null, error }
}

function invalidArgument(message: string) {
  const code = 'invalid_argument'
  return failed({ status: 0, code, message, errors: [{ code, message }] })
}

function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCodePoint(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

function encodeJson(json: string) {
  return base64Url(encoder.encode(json))
}

function apiError(value: unknown): ApiError | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('code' in value) ||
    !('message' in value)
  ) {
    return undefined
  }
  const path =
    'path' in value && Array.isArray(value.path)
      ? value.path.map((key: unknown) =>
          typeof key === 'number' ? key : String(key),
        )
      : undefined
  const error = { code: String(value.code), message: String(value.message) }
  return path === undefined ? error : { ...error, path }
}

// The API's error body is { status, errors: [{ code, message, path? }] } (http-api.md → Errors).
async function responseError(response: Response): Promise<PushError> {
  const json: unknown = await response.json().catch(() => undefined)
  const list =
    typeof json === 'object' &&
    json !== null &&
    'errors' in json &&
    Array.isArray(json.errors)
      ? json.errors
      : []
  const errors = list.map(apiError).filter((error) => error !== undefined)
  const first = errors[0] ?? {
    code: 'error',
    message: `HTTP ${response.status}`,
  }
  const error = {
    status: response.status,
    code: first.code,
    message: first.message,
    errors,
  }
  const retryAfter = Number(response.headers.get('Retry-After'))
  return Number.isFinite(retryAfter) && retryAfter > 0
    ? { ...error, retryAfter }
    : error
}

export class PushClient {
  readonly #appId: string
  readonly #appSecret: string
  readonly #baseUrl: string
  #key: Promise<CryptoKey> | undefined

  constructor(options: PushClientOptions) {
    this.#appId = options.appId
    this.#appSecret = options.appSecret
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '')
  }

  // HS256 user token for the client's tokenProvider (start.md → User token). Call it only for the user
  // your own session has logged in.
  async createUserToken(
    userId: string,
    options: { expiresIn?: number } = {},
  ): Promise<Result<string>> {
    const expiresIn = options.expiresIn ?? 3600
    if (!(expiresIn > 0 && expiresIn <= MAX_TOKEN_SECONDS)) {
      return invalidArgument(`expiresIn must be 1–${MAX_TOKEN_SECONDS} seconds`)
    }
    const iat = Math.floor(Date.now() / 1000)
    const claims = { sub: userId, app: this.#appId, iat, exp: iat + expiresIn }
    const header = JSON.stringify({ alg: 'HS256', typ: 'JWT' })
    const body = `${encodeJson(header)}.${encodeJson(JSON.stringify(claims))}`
    return ok(`${body}.${base64Url(await this.#sign(body))}`)
  }

  // The answer to a Pusher client's user sign-in (pusher-js's userAuthentication endpoint), for
  // the user your own session has logged in: { auth, user_data }, returned as the endpoint's JSON.
  async authenticateUser(
    socketId: string,
    user: { readonly id: string; readonly [key: string]: Json },
  ): Promise<{ auth: string; user_data: string }> {
    const userData = JSON.stringify(user)
    const hex = await this.#signHex(`${socketId}::user::${userData}`)
    return { auth: `${this.#appId}:${hex}`, user_data: userData }
  }

  // The answer to a channel authorization (the React Native SDK's channelAuthorizer, pusher-js's
  // channelAuthorization endpoint), once your own session allows the user on the channel. A
  // presence channel needs the member: its user id and the info others see.
  async authorizeChannel(
    socketId: string,
    channel: string,
    member?: { readonly user_id: string; readonly user_info?: Json },
  ): Promise<{ auth: string; channel_data?: string }> {
    if (member === undefined) {
      const hex = await this.#signHex(`${socketId}:${channel}`)
      return { auth: `${this.#appId}:${hex}` }
    }
    const channelData = JSON.stringify(member)
    const hex = await this.#signHex(`${socketId}:${channel}:${channelData}`)
    return { auth: `${this.#appId}:${hex}`, channel_data: channelData }
  }

  async #signHex(text: string) {
    return Array.from(await this.#sign(text), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
  }

  // HMAC-SHA256 with the app secret.
  async #sign(text: string) {
    this.#key ??= crypto.subtle.importKey(
      'raw',
      encoder.encode(this.#appSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    )
    return new Uint8Array(
      await crypto.subtle.sign('HMAC', await this.#key, encoder.encode(text)),
    )
  }

  // One event → { eventId }; an array of 1–100 → { eventIds } in the same order (http-api.md → Publish an event).
  publish(event: PublishEvent): Promise<Result<{ eventId: string }>>
  publish(
    events: ReadonlyArray<PublishEvent>,
  ): Promise<Result<{ eventIds: Array<string> }>>
  publish(input: PublishEvent | ReadonlyArray<PublishEvent>) {
    const body = Array.isArray(input) ? { events: input } : input
    return this.#request('POST', '/publish', JSON.stringify(body))
  }

  subscribe(topic: string, userId: string): Promise<ErrorResult> {
    return this.#send('PUT', this.#subscriberPath(topic, userId))
  }

  unsubscribe(topic: string, userId: string): Promise<ErrorResult> {
    return this.#send('DELETE', this.#subscriberPath(topic, userId))
  }

  // Call from your logout endpoint: the device stops getting the user's pushes even when the app
  // could not tell us (offline, or an iOS token the app cannot delete). Pass the deviceId the app
  // sent you (the client's deviceId).
  async removeDevice(userId: string, deviceId: string): Promise<ErrorResult> {
    // An empty id would make this the path that removes every device.
    if (!deviceId) {
      return { error: invalidArgument('deviceId is missing').error }
    }
    return this.#send(
      'DELETE',
      `${this.#devicesPath(userId)}/${encodeURIComponent(deviceId)}`,
    )
  }

  // "Log out everywhere": every device of the user stops getting pushes.
  removeAllDevices(userId: string): Promise<ErrorResult> {
    return this.#send('DELETE', this.#devicesPath(userId))
  }

  #devicesPath(userId: string) {
    return `/users/${encodeURIComponent(userId)}/devices`
  }

  #subscriberPath(topic: string, userId: string) {
    return `/topics/${encodeURIComponent(topic)}/subscribers/${encodeURIComponent(userId)}`
  }

  async #send(method: string, path: string): Promise<ErrorResult> {
    const { error } = await this.#request<null>(method, path)
    return { error }
  }

  // shortcut: no automatic retries; callers retry 429 rate_limited (retryAfter) and 5xx with their own eventIds.
  async #request<T>(
    method: string,
    path: string,
    body?: string,
  ): Promise<Result<T>> {
    try {
      const response = await fetch(
        `${this.#baseUrl}/v1/apps/${this.#appId}${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${this.#appSecret}`,
            'Content-Type': 'application/json',
          },
          body,
        },
      )
      if (!response.ok) {
        return failed(await responseError(response))
      }
      // 204 has no body: its data is null. Others are { data, meta } (http-api.md → Publish an event).
      const json: unknown =
        response.status === 204 ? null : await response.json()
      const data =
        typeof json === 'object' && json !== null && 'data' in json
          ? json.data
          : null
      // SAFETY: the response shape is the API's contract (start.md); the SDK does not re-validate it.
      return ok(data as T)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return failed({
        status: 0,
        code: 'network',
        message,
        errors: [{ code: 'network', message }],
      })
    }
  }
}
