// Sockets and delivery (start.md): Pusher's protocol 7 on /v1/apps/{appId}/ws, signed in by our
// user token. A user with a connected socket gets the event on their user channel and no push on
// any device, unless the push says always; a user without one gets a push on every device,
// captured here instead of sent. The sockets share the Pusher side's namespace, as on the cloud:
// a user signed in on /app/{key} by pusher:signin gets the same events.

import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

import type { RealtimeNamespace } from '@socketo/core'
import {
  createErrorMessage,
  createHandshakeMessage,
  generateSocketId,
  serializeMessage,
} from '@socketo/core'
import { WebSocketServer } from 'ws'
import type { WebSocket } from 'ws'

import { verifyUserToken } from './auth.ts'
import { decodeSegment } from './http.ts'
import type { App } from './http.ts'
import { isJsonObject, parseJson } from './json.ts'
import type { Json, JsonObject } from './json.ts'
import type { Publication } from './publish.ts'
import type { Device, State } from './state.ts'

const HEARTBEAT_SECONDS = 15
const SOCKETS_PER_USER = 10
// GET /local/pushes keeps the latest ones only, so a long session does not grow without end.
const KEPT_PUSHES = 1000

// Protocol 7 close codes (start.md → Close codes).
const CloseCode = {
  unknownApp: 4001,
  unsupportedProtocol: 4007,
  unauthorized: 4009,
  replaced: 4010,
  pongMissing: 4201,
}

interface Client {
  readonly ws: WebSocket
  readonly userId: string
  readonly socketId: string
  // When the client last sent anything; silent for two intervals means gone (start.md → Connect).
  heardAt: number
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

const MAX_RECEIPTS = 100

// The event ids of a socketo:opened message, the socket's POST /receipts (start.md → Worth adding);
// undefined for any other message. A malformed one is dropped, as on Socketo.
function openedEventIds(text: string): ReadonlyArray<string> | undefined {
  let message: Json
  try {
    message = parseJson(text)
  } catch {
    return undefined
  }
  if (!isJsonObject(message) || message.event !== 'socketo:opened') {
    return undefined
  }
  const data = isJsonObject(message.data) ? message.data : {}
  const { opened } = data
  const valid =
    Array.isArray(opened) &&
    opened.length >= 1 &&
    opened.length <= MAX_RECEIPTS &&
    opened.every((id) => typeof id === 'string' && id !== '')
  return valid ? opened.filter((id) => typeof id === 'string') : []
}

export class Hub {
  readonly #app: App
  readonly #state: State
  readonly #wss = new WebSocketServer({ noServer: true })
  readonly #clients = new Set<Client>()
  readonly #namespace: RealtimeNamespace
  readonly pushes: Array<CapturedPush> = []

  constructor(app: App, state: State, namespace: RealtimeNamespace) {
    this.#app = app
    this.#state = state
    this.#namespace = namespace
  }

  // GET /v1/apps/{appId}/ws?protocol=7&token= (start.md → Connect). A refusal is an accepted socket
  // that gets a pusher:error and a close code, as on the real server.
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const match = /^\/v1\/apps\/([^/]+)\/ws$/.exec(url.pathname)
    if (match === null) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
      return
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      // A bad frame must not reach the process as an uncaught error; ws closes the socket itself.
      ws.on('error', () => {})
      const protocol = url.searchParams.get('protocol')
      if (protocol !== null && protocol !== '7') {
        this.#refuse(
          ws,
          CloseCode.unsupportedProtocol,
          'Unsupported protocol version',
        )
        return
      }
      if (decodeSegment(match[1] ?? '') !== this.#app.appId) {
        this.#refuse(ws, CloseCode.unknownApp, 'Unknown app')
        return
      }
      const verified = verifyUserToken(
        url.searchParams.get('token') ?? '',
        this.#app.appId,
        this.#app.secret,
      )
      if (!verified.ok) {
        this.#refuse(
          ws,
          CloseCode.unauthorized,
          `Token rejected: ${verified.reason}`,
        )
        return
      }
      this.#accept(ws, verified.userId)
    })
  }

  #refuse(ws: WebSocket, code: number, message: string) {
    ws.send(serializeMessage(createErrorMessage(code, message)))
    ws.close(code, message)
  }

  #accept(ws: WebSocket, userId: string) {
    // At most SOCKETS_PER_USER: the oldest goes first, as it is most likely dead or forgotten.
    const own = [...this.#clients].filter((client) => client.userId === userId)
    for (const client of own.slice(
      0,
      Math.max(0, own.length + 1 - SOCKETS_PER_USER),
    )) {
      client.ws.close(CloseCode.replaced, 'Replaced by a newer connection')
    }
    const client: Client = {
      ws,
      userId,
      socketId: generateSocketId(),
      heardAt: Date.now(),
    }
    this.#clients.add(client)
    this.#namespace.connect({
      id: client.socketId,
      send: (message) => {
        if (ws.readyState === ws.OPEN) ws.send(message)
      },
      close: (code, reason) => ws.close(code, reason),
    })
    ws.on('message', (raw) => {
      client.heardAt = Date.now()
      const text = String(raw)
      const opened = openedEventIds(text)
      if (opened !== undefined) {
        if (opened.length > 0) {
          // eslint-disable-next-line no-console -- the local server's log is its terminal
          console.log(`opened ${opened.join(' ')} by ${userId}`)
        }
        return
      }
      this.#namespace.receive(client.socketId, text)
    })
    ws.on('close', () => {
      this.#clients.delete(client)
      this.#namespace.disconnect(client.socketId)
    })
    ws.send(
      serializeMessage(
        createHandshakeMessage(client.socketId, HEARTBEAT_SECONDS),
      ),
    )
    this.#namespace.signInVerified(client.socketId, userId)
    // eslint-disable-next-line no-console -- the local server's log is its terminal
    console.log(`connect ${userId} ${client.socketId}`)
  }

  // Ends every socket, for the server's shutdown.
  close() {
    for (const client of this.#clients) {
      client.ws.terminate()
    }
    this.#clients.clear()
    this.#wss.close()
  }

  // A socket that sent nothing for two intervals is gone without a close frame: closed with 4201,
  // so the user gets a push instead (start.md → Close codes). Checked when an event needs it.
  #closeSilent(userId: string) {
    const cutoff = Date.now() - 2 * HEARTBEAT_SECONDS * 1000
    for (const client of this.#clients) {
      if (client.userId === userId && client.heardAt < cutoff) {
        client.ws.close(CloseCode.pongMissing, 'Pong reply not received')
        this.#clients.delete(client)
        this.#namespace.disconnect(client.socketId)
      }
    }
  }

  publish(publication: Publication) {
    const { to } = publication
    const topic = 'topic' in to ? to.topic : null
    // On the user's channel, our fields in protocol 7's `data` (start.md → Events).
    const data = JSON.stringify({
      eventId: publication.eventId,
      topic,
      data: publication.data,
      push: publication.push,
      ts: publication.ts,
    })
    // A channel's subscribers, live only.
    if ('channel' in to) {
      this.#namespace.broadcast({
        channel: to.channel,
        event: publication.event,
        data,
      })
      return
    }
    const userIds =
      'userId' in to
        ? [to.userId]
        : [...(this.#state.topics.get(to.topic) ?? [])]
    const connected = new Set<string>()
    for (const userId of userIds) {
      this.#closeSilent(userId)
      if (
        this.#namespace.sendToUser(userId, publication.event, data).sent > 0
      ) {
        connected.add(userId)
      }
    }
    // A topic is also the channel of its name, live only.
    if (topic !== null) {
      this.#namespace.broadcast({
        channel: topic,
        event: publication.event,
        data,
      })
    }
    // Realtime-only events never push.
    const { push } = publication
    if (push === undefined) {
      return
    }
    for (const userId of userIds.filter(
      (id) => push.always === true || !connected.has(id),
    )) {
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
