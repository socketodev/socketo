import { createServer as createHttpServer } from 'node:http'

import { getRequestListener } from '@hono/node-server'
import {
  batchWebhookEvents,
  dispatchWebhookEvents,
  generateSocketId,
  isStringValue,
  RealtimeNamespace,
  serializeMessage,
} from '@socketo/core'
import type {
  AppPolicy,
  JsonValue,
  RealtimeConnection,
  RealtimeHooks,
  WebhookEndpointConfig,
  WebhookEvent,
} from '@socketo/core'
import type { WebSocket as WsSocket, WebSocketServer as WsServer } from 'ws'

import { signUserToken } from './push/auth.ts'
import type { Json } from './push/json.ts'
import { createPushServer } from './push/server.ts'
import type { PushApp, PushServer } from './push/server.ts'
import { createRestApp } from './rest.ts'

export type Logger = (...args: Array<unknown>) => void

export interface ServerOptions {
  port?: number
  host?: string
  appId?: string
  appKey?: string
  appSecret?: string
  enableClientEvents?: boolean
  verbose?: boolean
  logger?: Logger
  webhookUrl?: string
  webhookEvents?: Array<string>
  webhooks?: Array<WebhookEndpointConfig>
}

// One app: its id is its Pusher key unless one is given, and Socketo's push API on the same port
// serves it too.
export const DEFAULT_APP_ID = 'app_local'
export const DEFAULT_APP_SECRET = 'sk_local_dev'

// The host as clients on this computer write it in a URL: a wildcard bind is reached on localhost,
// an IPv6 address goes in brackets.
export function urlHost(host: string): string {
  if (host === '0.0.0.0' || host === '::') {
    return 'localhost'
  }
  return host.includes(':') ? `[${host}]` : host
}

function ts(): string {
  return new Date().toISOString().slice(11, 19)
}

function sendSocket(ws: WsSocket, message: string): void {
  try {
    ws.send(message)
  } catch {
    ws.close(4200, 'Send failed')
  }
}

function toConnection(id: string, ws: WsSocket): RealtimeConnection {
  return {
    id,
    send(message) {
      if (ws.readyState === ws.OPEN) {
        sendSocket(ws, message)
      }
    },
    close(code, reason) {
      try {
        ws.close(code, reason)
      } catch {
        // Socket may already be closed
      }
    },
  }
}

export class SocketoServer {
  public readonly port: number
  public readonly host: string
  public readonly appId: string
  public readonly appKey: string
  public readonly appSecret: string
  public readonly startTime: number = Date.now()
  public readonly webhookUrl?: string
  public readonly webhooks: Array<WebhookEndpointConfig> = []
  public verbose: boolean
  public readonly push: PushApp
  public logger: Logger
  private readonly namespace: RealtimeNamespace
  private readonly pushServer: PushServer
  private readonly timers = new Map<
    string,
    {
      activity: ReturnType<typeof setInterval>
      pong: ReturnType<typeof setTimeout> | null
    }
  >()
  private httpServer: ReturnType<typeof createHttpServer> | null = null
  private wss: WsServer | null = null
  private readonly sockets = new Set<WsSocket>()

  private readonly ACTIVITY_TIMEOUT = 120_000
  private readonly PONG_TIMEOUT = 30_000

  constructor(options: ServerOptions = {}) {
    this.port = options.port ?? 8787
    this.host = options.host || '0.0.0.0'
    this.appId = options.appId || options.appKey || DEFAULT_APP_ID
    this.appKey = options.appKey || this.appId
    this.appSecret = options.appSecret || DEFAULT_APP_SECRET
    this.webhookUrl = options.webhookUrl
    this.verbose = options.verbose ?? false
    this.logger = options.logger ?? console.log
    this.push = { appId: this.appId, secret: this.appSecret }

    if (options.webhooks) {
      this.webhooks = [...options.webhooks]
    } else if (options.webhookUrl) {
      this.webhooks = [
        {
          id: 'cli-default',
          url: options.webhookUrl,
          events: options.webhookEvents ?? [
            'channel_occupied',
            'channel_vacated',
            'member_added',
            'member_removed',
            'client_event',
          ],
          isEnabled: true,
        },
      ]
    }

    const policy: AppPolicy = {
      key: this.appKey,
      secret: this.appSecret,
      enableClientEvents: options.enableClientEvents ?? true,
    }

    const sendWebhooks = batchWebhookEvents((events) => {
      dispatchWebhookEvents({
        endpoints: this.webhooks,
        appKey: this.appKey,
        appSecret: this.appSecret,
        events,
        onError: (err) => {
          if (this.verbose) {
            this.log(`[${ts()}] webhook err  ${String(err)}`)
          }
        },
      }).catch((error: unknown) => {
        if (this.verbose) {
          this.log(`[${ts()}] webhook err  ${String(error)}`)
        }
      })
    })
    const emitWebhook = (event: WebhookEvent) => {
      if (this.webhooks.length > 0) {
        sendWebhooks(event)
      }
    }

    const hooks: RealtimeHooks = {
      onClientEvent: (event) => {
        if (this.verbose) {
          this.log(
            `[${ts()}] client-event ${event.event} on ${event.channel}`,
            event.data ?? '',
          )
        } else {
          this.log(`[${ts()}] client-event ${event.event} on ${event.channel}`)
        }
        const serialized = isStringValue(event.data)
          ? event.data
          : JSON.stringify(event.data)
        emitWebhook({
          name: 'client_event',
          channel: event.channel,
          event: event.event,
          data: serialized,
          socket_id: event.exceptId,
          user_id: event.userId,
        })
      },
      onMemberAdded: (channel, userId) => {
        this.log(`[${ts()}] member+     ${userId} → ${channel}`)
        emitWebhook({ name: 'member_added', channel, user_id: userId })
      },
      onMemberRemoved: (channel, userId) => {
        this.log(`[${ts()}] member-     ${userId} ← ${channel}`)
        emitWebhook({ name: 'member_removed', channel, user_id: userId })
      },
      onChannelOccupied: (channel) => {
        this.log(`[${ts()}] occupied    ${channel}`)
        emitWebhook({ name: 'channel_occupied', channel })
      },
      onChannelVacated: (channel) => {
        this.log(`[${ts()}] vacated     ${channel}`)
        emitWebhook({ name: 'channel_vacated', channel })
      },
    }

    this.namespace = new RealtimeNamespace(policy, hooks)
    this.pushServer = createPushServer(this.push, this.namespace)
  }

  public log(...args: Array<unknown>): void {
    this.logger(...args)
  }

  public setLogger(logger: Logger): void {
    this.logger = logger
  }

  // The push API's, for the REPL: POST /publish's body, the event ids.
  publishPush(body: Json): ReadonlyArray<string> {
    return this.pushServer.publish(body)
  }

  userDevices(userId: string) {
    return this.pushServer.devices(userId)
  }

  createUserToken(userId: string): string {
    return signUserToken(userId, this.push.appId, this.push.secret)
  }

  async listen(): Promise<void> {
    const { WebSocketServer } = await import('ws')
    const port = this.port
    const host = this.host
    const app = createRestApp(this)
    const appKey = this.appKey

    const push = this.pushServer
    const pusher = getRequestListener(app.fetch)
    const httpServer = createHttpServer((request, response) => {
      if (push.owns(request.url)) {
        push.request(request, response)
        return
      }
      void pusher(request, response)
    })
    this.httpServer = httpServer
    const wss = new WebSocketServer({ noServer: true })
    this.wss = wss

    httpServer.on('upgrade', (request, socket, head) => {
      if (push.owns(request.url)) {
        push.upgrade(request, socket, head)
        return
      }
      // A target like '//' is no URL; thrown here, it would end the process.
      const target = request.url ?? '/'
      if (!URL.canParse(target, 'http://localhost')) {
        socket.destroy()
        return
      }
      const url = new URL(target, 'http://localhost')
      const match = url.pathname.match(/^\/app\/([^/]+)$/)

      if (!match) {
        socket.destroy()
        return
      }
      if (appKey !== '*' && match[1] !== appKey) {
        wss.handleUpgrade(request, socket, head, (ws) => {
          this.rejectSocket(ws, 4001, 'Application does not exist')
        })
        return
      }

      const protocol = url.searchParams.get('protocol')
      if (!protocol) {
        wss.handleUpgrade(request, socket, head, (ws) => {
          this.rejectSocket(ws, 4008, 'No protocol version supplied')
        })
        return
      }
      if (protocol !== '7') {
        wss.handleUpgrade(request, socket, head, (ws) => {
          this.rejectSocket(ws, 4007, 'Unsupported protocol version')
        })
        return
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        // A bad frame must not reach the process as an uncaught error; ws closes the socket itself.
        ws.on('error', () => {})
        this.sockets.add(ws)
        const socketId = generateSocketId()
        this.namespace.connect(toConnection(socketId, ws))
        this.startActivityTimer(socketId, ws)

        sendSocket(
          ws,
          serializeMessage({
            event: 'pusher:connection_established',
            data: {
              socket_id: socketId,
              activity_timeout: 120,
            },
          }),
        )

        if (this.verbose) {
          this.log(`[${ts()}] connect    ${socketId}`)
        }

        ws.on('message', (rawData: string | Buffer) => {
          this.startActivityTimer(socketId, ws)
          const text = Buffer.isBuffer(rawData) ? rawData.toString() : rawData
          this.namespace.receive(socketId, text)
        })

        ws.on('close', () => {
          this.sockets.delete(ws)
          this.clearTimers(socketId)
          this.namespace.disconnect(socketId)
          if (this.verbose) {
            this.log(`[${ts()}] disconnect ${socketId}`)
          }
        })
      })
    })

    return new Promise<void>((resolve, reject) => {
      httpServer.once('error', (error: NodeJS.ErrnoException) => {
        reject(
          error.code === 'EADDRINUSE'
            ? new Error(
                `Port ${port} is in use: stop the other server or pass -p <port>`,
              )
            : error,
        )
      })
      httpServer.listen(port, host === '0.0.0.0' ? undefined : host, () =>
        resolve(),
      )
    })
  }

  async close(): Promise<void> {
    for (const [, timer] of this.timers) {
      clearInterval(timer.activity)
      if (timer.pong) {
        clearTimeout(timer.pong)
      }
    }
    this.timers.clear()

    for (const ws of this.sockets) {
      try {
        ws.terminate()
      } catch {
        // Socket already closed
      }
    }
    this.sockets.clear()
    this.pushServer.close()

    if (this.wss) {
      this.wss.close()
      this.wss = null
    }

    const httpServer = this.httpServer
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve())
      })
      this.httpServer = null
    }
  }

  public async broadcast(
    channel: string,
    event: string,
    data: JsonValue = {},
  ): Promise<number> {
    return this.namespace.broadcast({
      channel,
      event,
      data,
    })
  }

  public getChannelsInfo(): Map<
    string,
    { subscription_count: number; user_count: number }
  > {
    return this.namespace.getChannelsWithInfo()
  }

  public getPresenceUsers(channel: string): Array<{ id: string }> | null {
    return this.namespace.getChannelUsers(channel)
  }

  public getSocketsInfo(): Array<{
    id: string
    channels: Array<string>
    userId?: string
  }> {
    return this.namespace.getAllSessions().map((s) => ({
      id: s.id,
      channels: s.channels,
      userId: s.userId,
    }))
  }

  public terminateUser(userId: string): void {
    this.namespace.terminateUserConnections(userId)
  }

  public getStartTime(): number {
    return this.startTime
  }

  public getSocketCount(): number {
    return this.namespace.getSocketCount()
  }

  public getChannelsCount(): number {
    return this.namespace.getChannelsCount()
  }

  public getUsersCount(): number {
    return this.namespace.getUsersCount()
  }

  public getNamespace(): RealtimeNamespace {
    return this.namespace
  }

  public toggleVerbose(): boolean {
    this.verbose = !this.verbose
    return this.verbose
  }

  public printBanner(): void {
    const DIM = '\u001b[2m'
    // Primary brand color: oklch(60% .118 184.704) -> rgb(0, 150, 137)
    const PRIMARY = '\u001b[38;2;0;150;137m'
    const PRIMARY_BOLD = '\u001b[1;38;2;0;150;137m'
    const RESET = '\u001b[0m'

    const displayHost = urlHost(this.host)
    const wsUrl = `ws://${displayHost}:${this.port}`
    const restUrl = `http://${displayHost}:${this.port}`

    const isUnified =
      this.appId === this.appKey && this.appKey === this.appSecret

    const credLine = isUnified
      ? `  ${DIM}➜${RESET}  ${PRIMARY}App id/key/secret:${RESET}  ${this.appKey}`
      : `  ${DIM}➜${RESET}  ${PRIMARY}App ID:${RESET}             ${this.appId}\n  ${DIM}➜${RESET}  ${PRIMARY}App Key:${RESET}            ${this.appKey}\n  ${DIM}➜${RESET}  ${PRIMARY}App Secret:${RESET}         ${this.appSecret}`

    const webhookLine = this.webhookUrl
      ? `\n  ${DIM}➜${RESET}  ${PRIMARY}Webhook:${RESET}            ${this.webhookUrl}`
      : ''

    console.log(`
  ${PRIMARY_BOLD}⚡ Socketo Dev Server${RESET}

  ${PRIMARY_BOLD}Pusher protocol${RESET}
  ${DIM}➜${RESET}  ${PRIMARY}WebSocket:${RESET}          ${wsUrl}
  ${DIM}➜${RESET}  ${PRIMARY}REST API:${RESET}           ${restUrl}
${credLine}${webhookLine}

  ${PRIMARY_BOLD}Push API${RESET}
  ${DIM}➜${RESET}  ${PRIMARY}baseUrl:${RESET}            ${restUrl}
  ${DIM}➜${RESET}  ${PRIMARY}appId:${RESET}              ${this.push.appId}
  ${DIM}➜${RESET}  ${PRIMARY}secret:${RESET}             ${this.push.secret}
  ${DIM}Pushes are printed here, never sent.${RESET}

  ${DIM}➜${RESET}  ${PRIMARY}Verbose:${RESET}            ${this.verbose ? 'enabled' : 'disabled'} ${DIM}(/v to toggle)${RESET}

  ${DIM}Type${RESET} ${PRIMARY}/help${RESET} ${DIM}for interactive commands (e.g. /trigger)${RESET}
  ${DIM}Type${RESET} ${PRIMARY}/quit${RESET} ${DIM}or press Ctrl+C to stop${RESET}
`)
  }

  private rejectSocket(ws: WsSocket, code: number, message: string): void {
    ws.on('error', () => {})
    sendSocket(
      ws,
      serializeMessage({ event: 'pusher:error', data: { code, message } }),
    )
    ws.close(code, message)
  }

  private startActivityTimer(socketId: string, ws: WsSocket): void {
    this.clearTimers(socketId)
    const activity = setInterval(() => {
      sendSocket(ws, serializeMessage({ event: 'pusher:ping', data: {} }))
      const existing = this.timers.get(socketId)
      if (!existing) {
        return
      }
      if (existing.pong) {
        clearTimeout(existing.pong)
      }
      const pong = setTimeout(() => {
        this.clearTimers(socketId)
        try {
          ws.close(4201, 'Pong reply not received')
        } catch {
          // Socket may already be closed
        }
      }, this.PONG_TIMEOUT)
      existing.pong = pong
    }, this.ACTIVITY_TIMEOUT)
    this.timers.set(socketId, { activity, pong: null })
  }

  private clearTimers(socketId: string): void {
    const existing = this.timers.get(socketId)
    if (!existing) {
      return
    }
    clearInterval(existing.activity)
    if (existing.pong) {
      clearTimeout(existing.pong)
    }
    this.timers.delete(socketId)
  }
}
