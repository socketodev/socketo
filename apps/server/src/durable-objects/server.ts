import {
  createErrorMessage,
  createHandshakeMessage,
  type JsonValue,
  serializeMessage,
} from '@socketo/core'
import { DurableObject } from 'cloudflare:workers'

import type { BatchEvent, Event } from '@/api/schemas/apps'
import type { AppConfig } from '@/database/types'
import { WebSocketHandler } from '@/handlers/ws-handler'
import { ConnectionManager } from '@/managers/connection-manager'

// The app's config on a WebSocket upgrade, from the Worker (app-config.ts).
export const CONFIG_HEADER = 'X-Socketo-Config'

// One app's sockets, channels and presence. Its config comes from the Worker with every connection
// and REST call (cached there, src/app-config.ts), and is kept in this DO's own storage for a wake from
// hibernation by a socket message, so it never reads the DatabaseDO.
// shortcut: a DO that sees only socket messages, no connection or REST call, keeps its config
// until the next one; a rotated secret reaches it then.
export class ServerDO extends DurableObject<Env> {
  private config: AppConfig | undefined
  // The config as stored, to skip an unchanged one.
  private stored: string | undefined
  private connections: ConnectionManager
  private ws: WebSocketHandler

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.connections = new ConnectionManager(ctx)
    this.ws = new WebSocketHandler(ctx, this.connections)

    // A table of one row (not storage.kv), so its config can be read and edited like any SQL.
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)',
    )
    const [stored] = ctx.storage.sql
      .exec<{ value: string }>('SELECT value FROM config')
      .toArray()
    if (stored) {
      // SAFETY: only apply() writes the row, with JSON.stringify of an AppConfig.
      this.apply(JSON.parse(stored.value) as AppConfig, stored.value)
    }
  }

  // Applies a config that differs from the current one and stores it. The first one also restores
  // the sockets left from before a hibernation.
  private apply(config: AppConfig, stored?: string) {
    const json = JSON.stringify(config)
    if (json === this.stored) return
    const first = this.config === undefined
    this.config = config
    this.ws.configure(config.app, config.webhooks)
    if (json !== stored) {
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO config (id, value) VALUES (1, ?)',
        json,
      )
    }
    this.stored = json
    if (first) this.ws.restore()
  }

  public webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (!this.config) {
      ws.close(1011, 'App not configured')
      return
    }
    return this.ws.handleMessage(ws, message)
  }

  public webSocketClose(ws: WebSocket) {
    return this.ws.handleClose(ws)
  }

  public webSocketError(ws: WebSocket, error: Error) {
    console.error('WebSocket Error:', this.connections.socketId(ws), error)
  }

  public trigger(config: AppConfig, payload: Event) {
    this.apply(config)
    return this.ws.trigger(payload)
  }

  public triggerBatch(config: AppConfig, payload: BatchEvent) {
    this.apply(config)
    return this.ws.triggerBatch(payload)
  }

  public queryChannels(
    config: AppConfig,
    options?: { filterByPrefix?: string; info?: string },
  ) {
    this.apply(config)
    return this.ws.queryChannels(options)
  }

  public queryChannel(
    config: AppConfig,
    channelName: string,
    options?: { info?: string },
  ) {
    this.apply(config)
    return this.ws.queryChannel(channelName, options)
  }

  public queryChannelUsers(config: AppConfig, channelName: string) {
    this.apply(config)
    return this.ws.queryChannelUsers(channelName)
  }

  public terminateUserConnections(config: AppConfig, userId: string) {
    this.apply(config)
    this.ws.terminateUserConnections(userId)
  }

  public sendToUser(
    config: AppConfig,
    userId: string,
    event: string,
    data: JsonValue,
  ) {
    this.apply(config)
    return this.ws.sendToUser(userId, event, data)
  }

  public getSocketCount(config: AppConfig) {
    this.apply(config)
    return this.ws.getSocketCount()
  }

  // The Worker has checked the protocol and the app (api/routes/websocket.ts).
  public async fetch(request: Request): Promise<Response> {
    const header = request.headers.get(CONFIG_HEADER)
    if (!header) return new Response('Missing app config', { status: 400 })
    // SAFETY: only the Worker sets the header (api/routes/websocket.ts), from getAppConfig.
    this.apply(JSON.parse(header) as AppConfig)

    const maxConnections = this.config?.app.max_connections ?? 0
    if (!this.ws.canAcceptNewConnection(maxConnections)) {
      return rejectConnection(4004, 'Connection quota exceeded')
    }

    const { client, server, socketId } = this.connections.upgrade()
    this.ws.register(server, socketId)
    this.connections.sendTo(
      server,
      serializeMessage(createHandshakeMessage(socketId, 120)),
    )
    return new Response(null, { status: 101, webSocket: client })
  }
}

// A refused socket is accepted outside hibernation (no attachment, not in getWebSockets), told why
// and closed.
function rejectConnection(code: number, message: string): Response {
  const [client, server] = Object.values(new WebSocketPair())
  server.accept()
  server.send(serializeMessage(createErrorMessage(code, message)))
  server.close(code, message)
  return new Response(null, { status: 101, webSocket: client })
}
