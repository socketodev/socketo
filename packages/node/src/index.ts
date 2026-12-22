// Server SDK for Socketo (start.md → User token, http-api.md, push-setup.md). No dependencies: fetch and WebCrypto,
// so it runs on Node 20+, Bun, Deno and Workers. Methods that call the API do not throw: those with
// a response body resolve to { data, error }, those without (204) to { error }. The constructor
// throws on a missing appId or appSecret, so a missing env var shows at startup; authenticateUser
// and authorizeChannel reject with a TypeError on a malformed socket id or channel name.

export interface PushClientOptions {
  readonly appId: string
  /** Server credential; never ship it in a client. */
  readonly appSecret: string
  /** Only for the local server: `http://localhost:8787`. */
  readonly baseUrl?: string
  /** The Pusher key in channel and user signatures; only for a local server started with a different `--app-key`. Defaults to `appId`. */
  readonly appKey?: string
  /** Milliseconds before a request gives up with code `network`. Defaults to 10 000. */
  readonly timeout?: number
}

/** A user, a topic, or a channel; a channel reaches its subscribers live only, with no push. */
export type Target =
  | { readonly userId: string }
  | { readonly topic: string }
  | { readonly channel: string }

export interface PublishEvent {
  readonly to: Target
  readonly event: string
  /** A JSON object. Typed as object so that your own interfaces fit. */
  readonly data: object
  /** Omit for a realtime-only event: it never falls back to push. */
  readonly push?: {
    readonly title: string
    readonly body: string
    /** Picks the action buttons the app registered for this category. */
    readonly category?: string
    /** Push to every device even when the user is connected: reminders, security alerts. */
    readonly always?: boolean
  }
  /** Your own id, so the app drops the second copy when you retry. */
  readonly eventId?: string
}

/** A device whose push token you already have, from another push service. */
export interface ImportedDevice {
  readonly userId: string
  readonly platform: 'android' | 'ios'
  /** An FCM registration token, or an APNs device token as hex. */
  readonly token: string
  /** `apns` for an APNs token. Defaults to `fcm`. */
  readonly provider?: 'fcm' | 'apns'
  /** An APNs token of a development build. */
  readonly sandbox?: boolean
}

/**
 * status is the HTTP status, or 0 when no response came (code `network`) or the SDK refused the
 * call (code `invalid_argument`).
 */
export interface PushError {
  readonly status: number
  /** code and message of the first error; errors has them all, each with its path in the request. */
  readonly code: string
  readonly message: string
  readonly errors: ReadonlyArray<ApiError>
  /** Seconds, on 429 rate_limited; 429 quota_exceeded has none and is not retried. */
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

/** For calls whose endpoint returns no body (204). */
export interface ErrorResult {
  readonly error: PushError | null
}

const DEFAULT_BASE_URL = 'https://api.socketo.dev'
// The server accepts tokens up to 24 hours ahead (start.md → User token).
const MAX_TOKEN_SECONDS = 24 * 60 * 60
// The token's sub (start.md → User token).
const MAX_USER_ID_LENGTH = 128
const DEFAULT_TIMEOUT_MS = 10_000
const SOCKET_ID = /^\d+\.\d+$/
const CHANNEL_NAME = /^[\w=@,.;-]{1,164}$/
const encoder = new TextEncoder()

// Both come from the client and are signed joined by colons: unchecked, a channel named
// ':user::{"id":"admin"}' would get a valid sign-in signature for that user.
function checkSocketId(socketId: string) {
  if (!SOCKET_ID.test(socketId)) {
    throw new TypeError('Invalid socket id')
  }
}

function checkChannel(channel: string) {
  if (!CHANNEL_NAME.test(channel)) {
    throw new TypeError('Invalid channel name')
  }
}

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
  readonly #appKey: string
  readonly #baseUrl: string
  readonly #timeout: number
  #key: Promise<CryptoKey> | undefined

  constructor(options: PushClientOptions) {
    if (!options.appId || !options.appSecret) {
      throw new TypeError('PushClient needs appId and appSecret')
    }
    this.#appId = options.appId
    this.#appSecret = options.appSecret
    this.#appKey = options.appKey ?? options.appId
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '')
    this.#timeout = options.timeout ?? DEFAULT_TIMEOUT_MS
  }

  /**
   * HS256 user token for the client's tokenProvider. Call it only for the user your own session
   * has logged in. Valid for an hour; `expiresIn` in seconds, up to 24 hours.
   */
  async createUserToken(
    userId: string,
    options: { expiresIn?: number } = {},
  ): Promise<Result<string>> {
    const expiresIn = options.expiresIn ?? 3600
    // The server refuses a token whose exp is not an integer.
    if (
      !Number.isInteger(expiresIn) ||
      expiresIn < 1 ||
      expiresIn > MAX_TOKEN_SECONDS
    ) {
      return invalidArgument(
        `expiresIn must be a whole number of seconds, 1–${MAX_TOKEN_SECONDS}`,
      )
    }
    if (userId.length === 0 || userId.length > MAX_USER_ID_LENGTH) {
      return invalidArgument(
        `userId must be 1–${MAX_USER_ID_LENGTH} characters`,
      )
    }
    const iat = Math.floor(Date.now() / 1000)
    const claims = { sub: userId, app: this.#appId, iat, exp: iat + expiresIn }
    const header = JSON.stringify({ alg: 'HS256', typ: 'JWT' })
    const body = `${encodeJson(header)}.${encodeJson(JSON.stringify(claims))}`
    return ok(`${body}.${base64Url(await this.#sign(body))}`)
  }

  /**
   * The answer to a Pusher client's user sign-in (pusher-js's userAuthentication endpoint), for
   * the user your own session has logged in: `{ auth, user_data }`, returned as the endpoint's JSON.
   * Rejects with a TypeError on a malformed socket id.
   */
  async authenticateUser<User extends { readonly id: string }>(
    socketId: string,
    user: User,
  ): Promise<{ auth: string; user_data: string }> {
    checkSocketId(socketId)
    const userData = JSON.stringify(user)
    const hex = await this.#signHex(`${socketId}::user::${userData}`)
    return { auth: `${this.#appKey}:${hex}`, user_data: userData }
  }

  /**
   * The answer to a channel authorization (the React Native SDK's channelAuthorizer, pusher-js's
   * channelAuthorization endpoint), once your own session allows the user on the channel. A
   * presence channel needs the member: its user id and the info others see. Rejects with a TypeError
   * on a malformed socket id or channel name.
   */
  async authorizeChannel(
    socketId: string,
    channel: string,
    member?: { readonly user_id: string; readonly user_info?: unknown },
  ): Promise<{ auth: string; channel_data?: string }> {
    checkSocketId(socketId)
    checkChannel(channel)
    if (member === undefined) {
      const hex = await this.#signHex(`${socketId}:${channel}`)
      return { auth: `${this.#appKey}:${hex}` }
    }
    const channelData = JSON.stringify(member)
    const hex = await this.#signHex(`${socketId}:${channel}:${channelData}`)
    return { auth: `${this.#appKey}:${hex}`, channel_data: channelData }
  }

  async #signHex(text: string) {
    return Array.from(await this.#sign(text), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
  }

  // HMAC-SHA256 with the app secret.
  async #sign(text: string) {
    // A failed import is not kept: the next call tries again.
    this.#key ??= crypto.subtle
      .importKey(
        'raw',
        encoder.encode(this.#appSecret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      )
      .catch((error: unknown) => {
        this.#key = undefined
        throw error
      })
    return new Uint8Array(
      await crypto.subtle.sign('HMAC', await this.#key, encoder.encode(text)),
    )
  }

  /** One event → `{ eventId }`; an array of 1–100 → `{ eventIds }` in the same order. */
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

  /**
   * Devices whose push tokens you have from another push service: one → `{ deviceId }`, an array of
   * 1–100 → `{ deviceIds }` in the same order. `null` for a device that was not imported: its token
   * is already registered, or the user has 20 devices. Repeat a failed call right away, but do not
   * import an old list later: it brings back devices removed since, at a logout for example.
   */
  importDevices(
    device: ImportedDevice,
  ): Promise<Result<{ deviceId: string | null }>>
  importDevices(
    devices: ReadonlyArray<ImportedDevice>,
  ): Promise<Result<{ deviceIds: Array<string | null> }>>
  importDevices(input: ImportedDevice | ReadonlyArray<ImportedDevice>) {
    const body = Array.isArray(input) ? { devices: input } : input
    return this.#request('POST', '/devices/import', JSON.stringify(body))
  }

  /**
   * Call from your logout endpoint: the device stops getting the user's pushes even when the app
   * could not tell us (offline, or an iOS token the app cannot delete). Pass the deviceId the app
   * sent you (the client's deviceId).
   */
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

  /** "Log out everywhere": every device of the user stops getting pushes. */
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
    let response: Response
    try {
      response = await fetch(
        `${this.#baseUrl}/v1/apps/${encodeURIComponent(this.#appId)}${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${this.#appSecret}`,
            'Content-Type': 'application/json',
          },
          body,
          signal: AbortSignal.timeout(this.#timeout),
        },
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return failed({
        status: 0,
        code: 'network',
        message,
        errors: [{ code: 'network', message }],
      })
    }
    if (!response.ok) {
      return failed(await responseError(response))
    }
    // 204 has no body: its data is null. Others are { data, meta } (http-api.md → Publish an event).
    if (response.status === 204) {
      // SAFETY: only the 204 endpoints (#send) take T = null.
      return ok(null as T)
    }
    const json: unknown = await response.json().catch(() => undefined)
    if (typeof json !== 'object' || json === null || !('data' in json)) {
      // Accepted, but the answer is not the API's (a proxy's page): not a network error, since
      // retrying could send the event twice.
      const code = 'invalid_response'
      const message = `HTTP ${response.status} without the API's JSON body`
      return failed({
        status: response.status,
        code,
        message,
        errors: [{ code, message }],
      })
    }
    // SAFETY: the response shape is the API's contract (start.md); the SDK does not re-validate it.
    return ok(json.data as T)
  }
}
