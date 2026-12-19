// Sockets and delivery (start.md): a user with a connected socket gets the event over
// it and no push on any device; a user without one gets a push on every device, captured here
// instead of sent.

import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

import { WebSocketServer } from 'ws'
import type { WebSocket } from 'ws'

import { verifyUserToken } from './auth.ts'
import type { App } from './http.ts'
import { isJsonObject, parseJson } from './json.ts'
import type { JsonObject } from './json.ts'
import type { Publication } from './publish.ts'
import type { Device, State } from './state.ts'

const HEARTBEAT_SECONDS = 15
const SOCKETS_PER_USER = 5
const MAX_RECEIPTS = 100
// GET /local/pushes keeps the latest ones only, so a long session does not grow without end.
const KEPT_PUSHES = 1000
const PING = '{"type":"ping"}'
const PONG = '{"type":"pong"}'

const CloseCode = {
  protocolError: 4000,
  forbidden: 4003,
  replaced: 4004,
  invalidToken: 4100,
}

interface Client {
  readonly ws: WebSocket
  readonly userId: string
  readonly connectionId: string
}

// What a push would carry (start.md → What a push contains), with the device it would go to.
export interface CapturedPush {
  readonly eventId: string
  readonly event: string
  readonly topic: string | null
  readonly data: JsonObject
  readonly title: string
  readonly body: string
  readonly category?: string
  readonly userId: string
  readonly deviceId: string
  readonly platform: Device['platform']
  readonly provider: Device['provider']
  readonly sandbox: boolean
}

function errorMessage(code: string, message: string) {
  return JSON.stringify({ type: 'error', code, message })
}

// A receipts message ({ type, opened: 1–100 non-empty strings }) or undefined.
function readReceipts(text: string): ReadonlyArray<string> | undefined {
  try {
    const message = parseJson(text)
    if (!isJsonObject(message)) {
      return undefined
    }
    const { type, opened, ...rest } = message
    const valid =
      type === 'receipts' &&
      Object.keys(rest).length === 0 &&
      Array.isArray(opened) &&
      opened.length >= 1 &&
      opened.length <= MAX_RECEIPTS &&
      opened.every((id) => typeof id === 'string' && id.length > 0)
    return valid ? opened.map(String) : undefined
  } catch {
    return undefined
  }
}

export class Hub {
  readonly #app: App
  readonly #state: State
  readonly #wss = new WebSocketServer({ noServer: true })
  readonly #clients = new Set<Client>()
  readonly pushes: Array<CapturedPush> = []

  constructor(app: App, state: State) {
    this.#app = app
    this.#state = state
  }

  // GET /v1/apps/{appId}/ws?token= (start.md → Connect). A refusal is an accepted socket that gets an
  // error message and a close code, as on the real server (browsers cannot read a failed upgrade).
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const match = /^\/v1\/apps\/([^/]+)\/ws$/.exec(url.pathname)
    if (match === null) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
      return
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      const token = url.searchParams.get('token')
      if (token === null || token === '') {
        this.#refuse(
          ws,
          CloseCode.protocolError,
          'bad_request',
          'token is required',
        )
        return
      }
      if (decodeURIComponent(match[1] ?? '') !== this.#app.appId) {
        this.#refuse(ws, CloseCode.forbidden, 'forbidden', 'Unknown app')
        return
      }
      const verified = verifyUserToken(token, this.#app.appId, this.#app.secret)
      if (!verified.ok) {
        this.#refuse(
          ws,
          CloseCode.invalidToken,
          'invalid_token',
          `Token rejected: ${verified.reason}`,
        )
        return
      }
      this.#accept(ws, verified.userId)
    })
  }

  #refuse(ws: WebSocket, closeCode: number, code: string, message: string) {
    ws.send(errorMessage(code, message))
    ws.close(closeCode, message)
  }

  #accept(ws: WebSocket, userId: string) {
    // At most SOCKETS_PER_USER: the oldest goes first, as it is most likely dead or forgotten.
    const own = [...this.#clients].filter((client) => client.userId === userId)
    for (const client of own.slice(
      0,
      Math.max(0, own.length + 1 - SOCKETS_PER_USER),
    )) {
      this.#clients.delete(client)
      client.ws.send(
        errorMessage(
          'replaced',
          'A newer connection of this user took its place',
        ),
      )
      client.ws.close(CloseCode.replaced, 'Replaced by a newer connection')
    }
    const client: Client = { ws, userId, connectionId: `conn_${randomUUID()}` }
    this.#clients.add(client)
    ws.on('message', (raw) => this.#onMessage(client, String(raw)))
    ws.on('close', () => this.#clients.delete(client))
    ws.send(
      JSON.stringify({
        type: 'ready',
        connectionId: client.connectionId,
        heartbeat: HEARTBEAT_SECONDS,
      }),
    )
    // eslint-disable-next-line no-console -- the local server's log is its terminal
    console.log(`connect ${userId} ${client.connectionId}`)
  }

  #onMessage(client: Client, text: string) {
    if (text === PING) {
      client.ws.send(PONG)
      return
    }
    const opened = readReceipts(text)
    if (opened === undefined) {
      client.ws.send(
        errorMessage('bad_message', 'Unknown or malformed message'),
      )
      return
    }
    // eslint-disable-next-line no-console -- the local server's log is its terminal
    console.log(`opened ${opened.join(' ')} by ${client.userId}`)
  }

  publish(publication: Publication) {
    const topic = 'topic' in publication.to ? publication.to.topic : null
    const userIds =
      'userId' in publication.to
        ? [publication.to.userId]
        : [...(this.#state.topics.get(publication.to.topic) ?? [])]
    const message = JSON.stringify({
      type: 'event',
      event: publication.event,
      eventId: publication.eventId,
      topic,
      data: publication.data,
      push: publication.push,
      ts: publication.ts,
    })
    const connected = new Set<string>()
    for (const client of this.#clients) {
      if (userIds.includes(client.userId)) {
        client.ws.send(message)
        connected.add(client.userId)
      }
    }
    // Realtime-only events never push.
    const { push } = publication
    if (push === undefined) {
      return
    }
    for (const userId of userIds.filter((id) => !connected.has(id))) {
      for (const device of this.#state.userDevices(userId)) {
        const captured: CapturedPush = {
          eventId: publication.eventId,
          event: publication.event,
          topic,
          data: publication.data,
          ...push,
          userId,
          deviceId: device.deviceId,
          platform: device.platform,
          provider: device.provider,
          sandbox: device.sandbox,
        }
        this.pushes.push(captured)
        this.pushes.splice(0, Math.max(0, this.pushes.length - KEPT_PUSHES))
        // eslint-disable-next-line no-console -- the local server's log is its terminal
        console.log(
          `push ${publication.eventId} ${userId}:${device.platform} ${device.deviceId} "${push.title}"`,
        )
      }
    }
  }
}
