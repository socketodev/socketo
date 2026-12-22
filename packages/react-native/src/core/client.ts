// Platform-free client core (start.md): Pusher's protocol 7 on our socket, signed in by our user
// token. Uses only the globals React Native and Bun share (WebSocket, fetch, timers); the RN layer
// feeds app state, network changes and pushes in.

import type { ChannelAuthorizer } from './channels.ts'
import { Channel, needsAuth, parseChannelAuth } from './channels.ts'
import type { Json, JsonObject } from './json.ts'
import { isRecord, parseJson, stringField } from './json.ts'

export type { Json, JsonObject } from './json.ts'

export type Platform = 'android' | 'ios'
export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'ready'
  | 'waiting'
  | 'stopped'
export interface PushContent {
  readonly title: string
  readonly body: string
  readonly category?: string
}

export interface PushEvent {
  readonly event: string
  readonly eventId: string
  readonly topic: string | null
  readonly data: JsonObject
  // Present when the event has a push fallback.
  readonly push?: PushContent
}

// network: no response; http: a refused request; token: tokenProvider threw; error_N: a
// pusher:error with code N; close_N: the server refused the connection with N; push_token: the
// RN layer could not delete the native token.
export type ClientErrorCode =
  | 'network'
  | 'http'
  | 'token'
  | 'error'
  | 'push_token'
  | `error_${number}`
  | `close_${number}`

export interface ClientError {
  readonly code: ClientErrorCode
  readonly message: string
}

// Key-value storage (AsyncStorage in the RN layer).
export interface Storage {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

export interface DeviceToken {
  readonly token: string
  readonly provider?: 'fcm' | 'apns'
  readonly sandbox?: boolean
}

export interface ClientOptions {
  readonly appId: string
  // Sent once, when the device is registered (start.md → Register the device).
  readonly platform: Platform
  // Your backend's user token for the logged-in user (start.md → User token).
  readonly tokenProvider: () => Promise<string>
  readonly storage: Storage
  readonly baseUrl?: string
  // false: a push-only client (how-it-works.md → Notifications only). It never opens a socket, so its user is not an MAU;
  // events come only as pushes. Defaults to true.
  readonly realtime?: boolean
  // Your backend's answer for a private or presence channel (start.md → Channels); without it,
  // only public channels can be subscribed.
  readonly channelAuthorizer?: ChannelAuthorizer
  readonly onStateChange?: (state: ConnectionState) => void
  readonly onError?: (error: ClientError) => void
  // Whether the app is in the foreground at creation; false for a launch in the background, so no
  // socket opens until setAppState('active'). Defaults to true.
  readonly foreground?: boolean
}

type Handler = (event: PushEvent) => void

const DEFAULT_BASE_URL = 'https://api.socketo.dev'
// Byte for byte: the server answers this text without waking (start.md → Connect).
const PING = '{"event":"pusher:ping","data":{}}'
// The user's channel, where our events arrive (start.md → Events).
const USER_CHANNEL_PREFIX = '#server-to-user-'
// Protocol 7 close codes the client acts on (start.md → Close codes).
const CLOSE_UNAUTHORIZED = 4009
const PONG_TIMEOUT_MS = 10_000
const MAX_BACKOFF_SECONDS = 30
const DEDUPE_MS = 24 * 60 * 60 * 1000
const DEDUPE_MAX = 5000
const REGISTER_EVERY_MS = 24 * 60 * 60 * 1000
// Ask for a new token this long before it expires.
const TOKEN_MARGIN_MS = 60_000
// A receipt on the socket, as POST /receipts takes it (start.md → Recommended).
const OPENED_EVENT = 'socketo:opened'
// How long a receipt waits for the socket before it goes by HTTP.
const OPENED_WAIT_MS = 5000
// Reported eventIds kept in memory, oldest dropped first; the server counts a repeat once anyway.
const OPENED_KEEP = 1000
const SEEN_KEY = 'socketo:seen'
// Followed by the server and app: a device registered with one is unknown to another.
const DEVICE_KEY = 'socketo:device'

interface StoredDevice {
  readonly deviceId: string
  readonly token: string
  readonly provider: string
  readonly sandbox: boolean
  readonly at: number
}

function parseStoredDevice(text: string | null): StoredDevice | undefined {
  const value = parseJson(text ?? '')
  if (!isRecord(value)) {
    return undefined
  }
  const { deviceId, token, provider, sandbox, at } = value
  return typeof deviceId === 'string' &&
    typeof token === 'string' &&
    typeof provider === 'string' &&
    typeof sandbox === 'boolean' &&
    typeof at === 'number'
    ? { deviceId, token, provider, sandbox, at }
    : undefined
}

// The token's exp in ms; the client does not verify it, the server does.
function tokenExpiry(token: string) {
  const claims = parseJson(
    atob((token.split('.')[1] ?? '').replaceAll('-', '+').replaceAll('_', '/')),
  )
  const exp = isRecord(claims) ? claims.exp : undefined
  return typeof exp === 'number' ? exp * 1000 : 0
}

function parsePush(value: Json | undefined): PushContent | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const title = stringField(value, 'title')
  const body = stringField(value, 'body')
  const category = stringField(value, 'category')
  if (title === undefined || body === undefined) {
    return undefined
  }
  return category === undefined ? { title, body } : { title, body, category }
}

// An event on the user's channel (start.md → Events): protocol 7's `data` is JSON text holding
// eventId, topic, data and push. Undefined for anything else.
function parseEvent(message: JsonObject): PushEvent | undefined {
  const event = stringField(message, 'event')
  const channel = stringField(message, 'channel')
  const body = parseJson(stringField(message, 'data') ?? '')
  if (
    event === undefined ||
    channel?.startsWith(USER_CHANNEL_PREFIX) !== true ||
    !isRecord(body)
  ) {
    return undefined
  }
  const eventId = stringField(body, 'eventId')
  const topic = body.topic === null ? null : stringField(body, 'topic')
  const { data } = body
  if (eventId === undefined || topic === undefined || !isRecord(data)) {
    return undefined
  }
  const push = parsePush(body.push)
  const base = { event, eventId, topic, data }
  return push === undefined ? base : { ...base, push }
}

// A pusher: event's data: a JSON string, or an object (pusher:error, pusher:signin_success).
function systemData(message: JsonObject): JsonObject {
  const raw = message.data
  const data = isRecord(raw)
    ? raw
    : parseJson(stringField(message, 'data') ?? '')
  return isRecord(data) ? data : {}
}

export class CoreClient {
  readonly #options: ClientOptions
  readonly #baseUrl: string
  readonly #deviceKey: string
  readonly #handlers = new Map<string, Set<Handler>>()
  readonly #seen = new Map<string, number>()
  readonly #opened = new Set<string>()
  // Receipts waiting for the socket, and the timer that sends them by HTTP instead.
  readonly #pendingOpened: Array<string> = []
  #openedTimer: ReturnType<typeof setTimeout> | undefined
  #state: ConnectionState = 'idle'
  #socket: WebSocket | undefined
  #connectionId: string | undefined
  #token: { readonly value: string; readonly expiresAt: number } | undefined
  // Until logout: the client then never reconnects; create a new one for the next user.
  #started = true
  #foreground: boolean
  #online = true
  // While #connect waits for a token, so a second call does not open a second socket.
  #connecting = false
  #attempt = 0
  // Device requests, one at a time: two registrations at once would each create a device.
  #deviceWork: Promise<unknown> = Promise.resolve()
  #timers = new Set<ReturnType<typeof setTimeout>>()
  #pingTimer: ReturnType<typeof setInterval> | undefined
  #pongTimer: ReturnType<typeof setTimeout> | undefined
  #loaded: Promise<void> | undefined
  #device: StoredDevice | undefined
  readonly #channels = new Map<string, Channel>()

  // Connects on its own: create it after login. The socket then follows app state and
  // the network (setAppState, networkChanged); there is no connect or disconnect.
  constructor(options: ClientOptions) {
    this.#options = options
    this.#foreground = options.foreground ?? true
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '')
    this.#deviceKey = `${DEVICE_KEY}:${this.#baseUrl}:${options.appId}`
    void this.#load().then(() => this.#connectIfWanted())
  }

  get state() {
    return this.#state
  }

  get connectionId() {
    return this.#connectionId
  }

  // A channel on the same socket (start.md → Channels), subscribed now if connected and again on
  // every reconnect. The same name gives the same Channel.
  subscribe(name: string) {
    const known = this.#channels.get(name)
    if (known !== undefined) {
      return known
    }
    const channel = new Channel(name, (message) => this.#send(message))
    this.#channels.set(name, channel)
    if (this.#options.realtime === false) {
      channel.fail(undefined, 'No channels with realtime: false')
      return channel
    }
    if (this.#state === 'ready') {
      void this.#join(channel)
    }
    return channel
  }

  unsubscribe(name: string) {
    const channel = this.#channels.get(name)
    if (channel === undefined) {
      return
    }
    this.#channels.delete(name)
    // Also while the server's answer is on its way: it subscribes first, then unsubscribes.
    if (channel.requested) {
      this.#send({ event: 'pusher:unsubscribe', data: { channel: name } })
    }
    channel.reset()
  }

  // Known once a device is registered; send it to your backend's logout (removeDevice).
  get deviceId() {
    return this.#device?.deviceId
  }

  // From the platform's app state: the socket closes at once in the background on both platforms;
  // from then on events come as pushes the system shows (start.md → Foreground and background). A grace period would
  // race Android's cached apps freezer, which can freeze the app ~10 s after backgrounding.
  async setAppState(state: 'active' | 'background') {
    if (state === 'active') {
      this.#foreground = true
      // A refusal such as 4004 or 4010 is tried again when the app is next opened (start.md → Close codes).
      if (this.#state === 'stopped') {
        this.#setState('idle')
      }
      this.#connectIfWanted()
      return
    }
    this.#foreground = false
    this.#close(1000)
    await this.#saveSeen()
  }

  // From the platform's network state: a changed network may have killed the socket without a
  // close frame, so reconnect at once (start.md → Reconnect).
  networkChanged(online: boolean) {
    this.#online = online
    this.#close(1000)
    this.#attempt = 0
    this.#connectIfWanted()
  }

  // Returns a function that removes the handler, as off does.
  on(event: string, handler: Handler) {
    const handlers = this.#handlers.get(event) ?? new Set()
    handlers.add(handler)
    this.#handlers.set(event, handlers)
    return () => this.off(event, handler)
  }

  off(event: string, handler: Handler) {
    this.#handlers.get(event)?.delete(handler)
  }

  // A push's data (start.md → What a push contains: eventId, event, topic, payload as JSON text), from a tapped
  // notification or a data-only push. Dispatched once per eventId across both channels; resolves
  // to the parsed event either way.
  async handlePushData(data: {
    readonly [key: string]: string | undefined
  }): Promise<PushEvent | undefined> {
    await this.#load()
    const { eventId, event, topic, payload, title, body, category } = data
    const parsed = parseJson(payload ?? '')
    if (eventId === undefined || event === undefined || !isRecord(parsed)) {
      return undefined
    }
    const base = { event, eventId, topic: topic ?? null, data: parsed }
    const pushEvent =
      title === undefined || body === undefined
        ? base
        : {
            ...base,
            push:
              category === undefined
                ? { title, body }
                : { title, body, category },
          }
    this.#dispatch(pushEvent)
    return pushEvent
  }

  // The user opened a notification (start.md → Recommended). Reported once per eventId: on the
  // socket when it is up; a tap usually opens the app before it is, so the receipt waits for it up
  // to OPENED_WAIT_MS, then goes by POST /receipts. Without a socket to wait for (realtime: false,
  // after logout, or waitForSocket false: a button that leaves the app in the background), by
  // POST /receipts at once.
  async reportOpened(eventId: string, options?: { waitForSocket?: boolean }) {
    if (this.#opened.has(eventId)) {
      return
    }
    this.#opened.add(eventId)
    if (this.#opened.size > OPENED_KEEP) {
      this.#opened.delete(this.#opened.values().next().value ?? eventId)
    }
    if (this.#sendOpened([eventId])) {
      return
    }
    if (
      this.#options.realtime === false ||
      !this.#started ||
      options?.waitForSocket === false
    ) {
      await this.#postOpened([eventId])
      return
    }
    this.#pendingOpened.push(eventId)
    this.#openedTimer ??= setTimeout(() => {
      void this.#flushOpened()
    }, OPENED_WAIT_MS)
  }

  #sendOpened(eventIds: ReadonlyArray<string>) {
    return this.#send({ event: OPENED_EVENT, data: { opened: [...eventIds] } })
  }

  async #postOpened(eventIds: ReadonlyArray<string>) {
    this.#httpError(
      'POST /receipts',
      await this.#http(
        'POST',
        '/receipts',
        JSON.stringify({ opened: [...eventIds] }),
      ),
    )
  }

  // The waiting receipts: on the socket when it is up, by HTTP otherwise. Offline they keep waiting,
  // for the socket's sign-in or the next flush, since a request now would fail and be lost.
  async #flushOpened() {
    clearTimeout(this.#openedTimer)
    this.#openedTimer = undefined
    if (!this.#online) {
      return
    }
    const eventIds = this.#pendingOpened.splice(0)
    if (eventIds.length === 0 || this.#sendOpened(eventIds)) {
      return
    }
    await this.#postOpened(eventIds)
  }

  // Registers the native push token (start.md → Register the device): the first call creates the device and gets
  // its deviceId, later ones only send a new token. Skipped when nothing changed in the last 24
  // hours; resolves to whether a request was made and succeeded.
  registerDevice(device: DeviceToken) {
    return this.#serial(() => this.#register(device))
  }

  async #register(device: DeviceToken) {
    await this.#load()
    // Logged out while the permission prompt was open: this user must get no more pushes here.
    if (!this.#started) {
      return false
    }
    const record = {
      token: device.token,
      provider: device.provider ?? 'fcm',
      sandbox: device.sandbox ?? false,
    }
    const stored = this.#device
    if (
      stored !== undefined &&
      stored.token === record.token &&
      stored.provider === record.provider &&
      stored.sandbox === record.sandbox &&
      Date.now() - stored.at < REGISTER_EVERY_MS
    ) {
      return false
    }
    if (stored !== undefined) {
      const updated = await this.#http(
        'PUT',
        `/devices/${stored.deviceId}`,
        JSON.stringify(record),
      )
      if (updated?.ok === true) {
        await this.#saveDevice({
          ...record,
          deviceId: stored.deviceId,
          at: Date.now(),
        })
        return true
      }
      // Any other answer than 404 (device gone): try again on the next call.
      if (updated?.status !== 404) {
        this.#httpError('PUT /devices', updated)
        return false
      }
    }
    const created = await this.#http(
      'POST',
      '/devices',
      JSON.stringify({ platform: this.#options.platform, ...record }),
    )
    const json: Json | undefined =
      created?.ok === true ? parseJson(await created.text()) : undefined
    // The body is { data: { deviceId }, meta } (start.md → Register the device).
    const data = isRecord(json) ? json.data : undefined
    const deviceId = isRecord(data) ? stringField(data, 'deviceId') : undefined
    if (deviceId === undefined) {
      this.#httpError('POST /devices', created)
      return false
    }
    await this.#saveDevice({ ...record, deviceId, at: Date.now() })
    return true
  }

  // The user turned notifications off: the device gets no more pushes, the socket stays. Resolves to
  // whether it worked; after a failure the device is kept, so the call can be repeated.
  unregisterDevice() {
    return this.#serial(() => this.#unregister())
  }

  async #unregister() {
    await this.#load()
    if (this.#device === undefined) {
      return true
    }
    const removed = await this.#http(
      'DELETE',
      `/devices/${this.#device.deviceId}`,
    )
    if (removed?.ok !== true) {
      this.#httpError('DELETE /devices', removed)
      return false
    }
    this.#device = undefined
    await this.#options.storage.removeItem(this.#deviceKey)
    return true
  }

  // The device stops getting this user's pushes and the socket closes for good. Resolves to whether
  // the device was unregistered (when not, send its deviceId to your backend later); the RN layer
  // also deletes an FCM token. The socket closes first, so no event of this user arrives meanwhile.
  async logout() {
    this.#started = false
    this.#close(1000)
    const removed = await this.#serial(async () => {
      await this.#load()
      const deviceId = this.#device?.deviceId
      this.#device = undefined
      await this.#options.storage.removeItem(this.#deviceKey)
      if (deviceId === undefined) {
        return true
      }
      const response = await this.#http('DELETE', `/devices/${deviceId}`)
      this.#httpError('DELETE /devices', response)
      return response?.ok === true
    })
    this.#token = undefined
    await this.#saveSeen()
    return removed
  }

  // Runs device work after the work before it, whether that succeeded or not.
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#deviceWork.then(work, work)
    this.#deviceWork = run.catch(() => undefined)
    return run
  }

  #setState(state: ConnectionState) {
    if (this.#state !== state) {
      this.#state = state
      this.#options.onStateChange?.(state)
    }
  }

  #error(code: ClientErrorCode, message: string) {
    this.#options.onError?.({ code, message })
  }

  #load() {
    // An unreadable store starts with an empty dedupe set.
    this.#loaded ??= Promise.all([
      this.#options.storage.getItem(SEEN_KEY),
      this.#options.storage.getItem(this.#deviceKey),
    ])
      .then(([seen, device]) => {
        this.#device = parseStoredDevice(device)
        const stored = parseJson(seen ?? '')
        if (isRecord(stored)) {
          for (const [eventId, at] of Object.entries(stored)) {
            if (typeof at === 'number') {
              this.#seen.set(eventId, at)
            }
          }
        }
      })
      .catch(() => undefined)
    return this.#loaded
  }

  async #saveDevice(device: StoredDevice) {
    this.#device = device
    await this.#options.storage.setItem(this.#deviceKey, JSON.stringify(device))
  }

  // Written only on backgrounding and logout (start.md → Recommended).
  async #saveSeen() {
    // Not before the stored set is read: saving the empty one would lose it.
    await this.#load()
    this.#pruneSeen()
    await this.#options.storage.setItem(
      SEEN_KEY,
      JSON.stringify(Object.fromEntries(this.#seen)),
    )
  }

  #pruneSeen() {
    const cutoff = Date.now() - DEDUPE_MS
    for (const [eventId, at] of this.#seen) {
      if (at < cutoff || this.#seen.size > DEDUPE_MAX) {
        this.#seen.delete(eventId)
      }
    }
  }

  #dispatch(event: PushEvent) {
    if (this.#seen.has(event.eventId)) {
      return
    }
    this.#seen.set(event.eventId, Date.now())
    if (this.#seen.size > DEDUPE_MAX) {
      this.#pruneSeen()
    }
    for (const name of [event.event, '*']) {
      for (const handler of this.#handlers.get(name) ?? []) {
        handler(event)
      }
    }
  }

  async #userToken(fresh: boolean) {
    if (
      !fresh &&
      this.#token !== undefined &&
      this.#token.expiresAt - TOKEN_MARGIN_MS > Date.now()
    ) {
      return this.#token.value
    }
    const value = await this.#options.tokenProvider()
    this.#token = { value, expiresAt: tokenExpiry(value) }
    return value
  }

  // undefined when no request could be made or no response came (reported as token or network).
  async #http(method: string, path: string, body?: string) {
    let token: string
    try {
      token = await this.#userToken(false)
    } catch (error) {
      this.#error(
        'token',
        error instanceof Error ? error.message : String(error),
      )
      return undefined
    }
    try {
      const response = await fetch(
        `${this.#baseUrl}/v1/apps/${this.#options.appId}${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body,
        },
      )
      if (response.status === 401) {
        this.#token = undefined
      }
      return response
    } catch (error) {
      this.#error(
        'network',
        error instanceof Error ? error.message : String(error),
      )
      return undefined
    }
  }

  #httpError(what: string, response: Response | undefined) {
    if (response !== undefined && !response.ok) {
      this.#error('http', `${what}: HTTP ${response.status}`)
    }
  }

  #wanted() {
    return (
      this.#options.realtime !== false &&
      this.#started &&
      this.#foreground &&
      this.#online &&
      this.#state !== 'stopped'
    )
  }

  #connectIfWanted() {
    if (
      this.#wanted() &&
      this.#socket === undefined &&
      this.#state !== 'waiting'
    ) {
      void this.#connect(false)
    }
  }

  async #connect(freshToken: boolean) {
    if (this.#connecting) {
      return
    }
    this.#connecting = true
    this.#setState('connecting')
    let token: string
    try {
      token = await this.#userToken(freshToken)
    } catch (error) {
      this.#error(
        'token',
        error instanceof Error ? error.message : String(error),
      )
      this.#backoff()
      return
    } finally {
      this.#connecting = false
    }
    if (!this.#wanted() || this.#socket !== undefined) {
      // Not wanted anymore (background, offline, logout) while the token came.
      if (this.#socket === undefined) {
        this.#setState('idle')
      }
      return
    }
    const url = `${this.#baseUrl.replace(/^http/, 'ws')}/v1/apps/${this.#options.appId}/ws?protocol=7&token=${encodeURIComponent(token)}`
    const socket = new WebSocket(url)
    this.#socket = socket
    socket.addEventListener('message', (message) =>
      this.#onMessage(socket, String(message.data)),
    )
    socket.addEventListener('close', (close) =>
      this.#onClose(socket, close.code ?? 1006),
    )
  }

  #onMessage(socket: WebSocket, text: string) {
    const message = parseJson(text)
    if (!isRecord(message) || socket !== this.#socket) {
      return
    }
    switch (stringField(message, 'event')) {
      case 'pusher:connection_established': {
        const data = systemData(message)
        this.#connectionId = stringField(data, 'socket_id')
        const timeout = data.activity_timeout
        this.#startPing(
          socket,
          (typeof timeout === 'number' ? timeout : 15) * 1000,
        )
        break
      }
      // Our token signed the socket in at connect: events can arrive from now on.
      case 'pusher:signin_success': {
        this.#attempt = 0
        this.#setState('ready')
        for (const channel of this.#channels.values()) {
          void this.#join(channel)
        }
        void this.#flushOpened()
        break
      }
      case 'pusher:pong': {
        clearTimeout(this.#pongTimer)
        break
      }
      case 'pusher:error': {
        const data = systemData(message)
        const code = typeof data.code === 'number' ? data.code : undefined
        const text = stringField(data, 'message') ?? ''
        this.#error(code === undefined ? 'error' : `error_${code}`, text)
        const name = stringField(message, 'channel')
        if (name !== undefined) {
          this.#channels.get(name)?.fail(code, text)
        }
        break
      }
      default: {
        const channel = this.#channels.get(
          stringField(message, 'channel') ?? '',
        )
        if (channel !== undefined) {
          channel.receive(message)
          break
        }
        const event = parseEvent(message)
        if (event !== undefined) {
          this.#dispatch(event)
        }
        break
      }
    }
  }

  #startPing(socket: WebSocket, intervalMs: number) {
    clearInterval(this.#pingTimer)
    this.#pingTimer = setInterval(() => {
      socket.send(PING)
      clearTimeout(this.#pongTimer)
      // No pong: the connection is dead even if no close came. Close it, so the server stops
      // counting it, and reconnect at once (start.md → Recommended).
      this.#pongTimer = setTimeout(() => {
        this.#drop(socket)
        socket.close(1000)
        this.#attempt = 0
        this.#connectIfWanted()
      }, PONG_TIMEOUT_MS)
    }, intervalMs)
  }

  // start.md → Close codes: what to do depends on the close code's range.
  #onClose(socket: WebSocket, code: number) {
    if (socket !== this.#socket) {
      return
    }
    this.#drop(socket)
    // The token was refused: one immediate retry with a new one; a second refusal backs off.
    if (code === CLOSE_UNAUTHORIZED && this.#wanted()) {
      this.#token = undefined
      if (this.#attempt === 0) {
        this.#attempt = 1
        void this.#connect(true)
      } else {
        this.#backoff()
      }
      return
    }
    if (code >= 4000 && code < 4100) {
      this.#setState('stopped')
      this.#error(
        `close_${code}`,
        'The server refused the connection; check the configuration',
      )
      return
    }
    if (!this.#wanted()) {
      this.#setState('idle')
      return
    }
    // Reconnect at once, with a new token: the backend decides whether the user may come back. A
    // second one before signin_success backs off, so a server that keeps closing is no loop.
    if (code >= 4200 && code < 4300) {
      this.#token = undefined
      if (this.#attempt === 0) {
        this.#attempt = 1
        void this.#connect(true)
        return
      }
    }
    this.#backoff()
  }

  #drop(socket: WebSocket) {
    clearInterval(this.#pingTimer)
    clearTimeout(this.#pongTimer)
    if (this.#socket === socket) {
      this.#socket = undefined
      this.#connectionId = undefined
      for (const channel of this.#channels.values()) {
        channel.reset()
      }
    }
  }

  #send(message: JsonObject) {
    if (this.#socket === undefined || this.#state !== 'ready') {
      return false
    }
    this.#socket.send(JSON.stringify(message))
    return true
  }

  // Subscribes on the current connection; a private or presence channel asks the authorizer
  // first, for this connection's socket_id.
  async #join(channel: Channel) {
    const socket = this.#socket
    const socketId = this.#connectionId
    if (socket === undefined || socketId === undefined) {
      return
    }
    if (!needsAuth(channel.name)) {
      if (
        this.#send({
          event: 'pusher:subscribe',
          data: { channel: channel.name },
        })
      ) {
        channel.sent()
      }
      return
    }
    const authorizer = this.#options.channelAuthorizer
    if (authorizer === undefined) {
      channel.fail(
        undefined,
        'No channelAuthorizer for a private or presence channel',
      )
      return
    }
    let auth
    try {
      auth = await authorizer(socketId, channel.name)
    } catch (error) {
      channel.fail(
        undefined,
        error instanceof Error ? error.message : String(error),
      )
      return
    }
    // Reconnected, or unsubscribed, meanwhile: the answer is for another socket_id.
    if (
      socket !== this.#socket ||
      this.#channels.get(channel.name) !== channel
    ) {
      return
    }
    // Your backend's answer, checked at run time: an error body would only get a refusal.
    const checked = parseChannelAuth(auth)
    const signature = checked?.auth
    const channelData = checked?.channel_data
    if (signature === undefined) {
      channel.fail(undefined, 'channelAuthorizer returned no auth')
      return
    }
    const member = parseJson(channelData ?? '')
    const sent = this.#send({
      event: 'pusher:subscribe',
      data: {
        channel: channel.name,
        auth: signature,
        ...(channelData === undefined ? null : { channel_data: channelData }),
      },
    })
    if (sent) {
      channel.sent(
        isRecord(member) ? stringField(member, 'user_id') : undefined,
      )
    }
  }

  // Full jitter (start.md → Reconnect).
  #backoff() {
    if (!this.#wanted()) {
      this.#setState('idle')
      return
    }
    const jitter =
      Math.random() * Math.min(MAX_BACKOFF_SECONDS, 2 ** this.#attempt) * 1000
    this.#attempt += 1
    this.#setState('waiting')
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      this.#setState('connecting')
      this.#connectIfWanted()
    }, jitter)
    this.#timers.add(timer)
  }

  // Our own close: no reconnect from its close event.
  #close(code: number) {
    for (const timer of this.#timers) {
      clearTimeout(timer)
    }
    this.#timers.clear()
    const socket = this.#socket
    if (socket !== undefined) {
      this.#drop(socket)
      socket.close(code)
    }
    // No socket to wait for now (background, logout): waiting receipts go by HTTP.
    void this.#flushOpened()
    if (this.#state !== 'stopped') {
      this.#setState('idle')
    }
  }
}
