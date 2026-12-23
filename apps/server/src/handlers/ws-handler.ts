import {
  batchWebhookEvents,
  dispatchWebhookEvents,
  isStringValue,
  RealtimeNamespace,
} from '@socketo/core'
import type {
  AppPolicy,
  JsonValue,
  WebhookEndpointConfig,
  WebhookEvent,
} from '@socketo/core'

import type { BatchEvent, Event } from '../api/schemas/apps'
import type { App } from '../database/types'
import { MAX_ATTACHMENT_BYTES } from '../managers/connection-manager'
import type { ConnectionManager } from '../managers/connection-manager'
export class WebSocketHandler {
  private namespace: RealtimeNamespace | undefined
  private webhooks: Array<WebhookEndpointConfig> = []
  private config: App | undefined

  constructor(
    private ctx: DurableObjectState,
    private connections: ConnectionManager,
  ) {
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(
        JSON.stringify({ event: 'pusher:ping', data: {} }),
        JSON.stringify({ event: 'pusher:pong', data: {} }),
      ),
    )
  }

  public configure(
    config: App,
    webhooks: Array<WebhookEndpointConfig> = [],
  ): RealtimeNamespace {
    this.config = config
    this.webhooks = webhooks
    const policy = this.toPolicy(config)

    if (!this.namespace) {
      this.namespace = new RealtimeNamespace(policy, {
        onChannelOccupied: (channel) => {
          this.emitWebhook({ name: 'channel_occupied', channel })
        },
        onChannelVacated: (channel) => {
          this.emitWebhook({ name: 'channel_vacated', channel })
        },
        onMemberAdded: (channel, userId) => {
          this.emitWebhook({ name: 'member_added', channel, user_id: userId })
        },
        onMemberRemoved: (channel, userId) => {
          this.emitWebhook({ name: 'member_removed', channel, user_id: userId })
        },
        onClientEvent: (event) => {
          this.emitWebhook({
            name: 'client_event',
            channel: event.channel,
            event: event.event,
            data: isStringValue(event.data)
              ? event.data
              : JSON.stringify(event.data),
            socket_id: event.exceptId,
            user_id: event.userId,
          })
        },
      })
    } else {
      this.namespace.updatePolicy(policy)
    }

    return this.namespace
  }

  public restore() {
    const namespace = this.getNamespace()
    for (const { ws, state } of this.connections.restore()) {
      namespace.restore(this.connections.toConnection(state.id, ws), state)
    }
  }

  public getNamespace(): RealtimeNamespace {
    if (!this.namespace) {
      throw new Error(`App not found for key: ${this.ctx.id.name}`)
    }
    return this.namespace
  }

  public register(ws: WebSocket, socketId: string) {
    this.getNamespace().connect(this.connections.toConnection(socketId, ws))
  }

  public handleMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const socketId = this.connections.socketId(ws)
    if (!socketId) {
      ws.close(1002, 'Invalid connection state')
      return
    }
    if (typeof message !== 'string') {
      return
    }
    this.getNamespace().receive(socketId, message)
  }

  public handleClose(ws: WebSocket) {
    const socketId = this.connections.socketId(ws)
    if (socketId) {
      this.namespace?.disconnect(socketId)
    }
  }

  public trigger(payload: Event) {
    return this.getNamespace().trigger(payload)
  }

  public triggerBatch(payload: BatchEvent) {
    return this.getNamespace().triggerBatch(payload)
  }

  public queryChannels(options?: { filterByPrefix?: string; info?: string }) {
    return this.getNamespace().queryChannels(options)
  }

  public queryChannel(channel: string, options?: { info?: string }) {
    return this.getNamespace().queryChannel(channel, options)
  }

  public queryChannelUsers(channel: string) {
    return this.getNamespace().queryChannelUsers(channel)
  }

  public terminateUserConnections(userId: string) {
    this.getNamespace().terminateUserConnections(userId)
  }

  public sendToUser(
    userId: string,
    event: string,
    data: JsonValue,
  ): { sent: number } {
    return this.getNamespace().sendToUser(userId, event, data)
  }

  public getSocketCount() {
    return this.namespace?.getSocketCount() ?? this.connections.getSocketCount()
  }

  public canAcceptNewConnection(maxConnections: number) {
    if (maxConnections === -1) {
      return true
    }
    return this.getSocketCount() + 1 <= maxConnections
  }

  private emitWebhook(event: WebhookEvent) {
    if (this.webhooks.length === 0 || !this.config) {
      return
    }
    this.sendWebhooks(event)
  }

  // One request per endpoint for all the events of one DO event (a close in 50 presence channels
  // raises 100), so they stay within the subrequest limit.
  private sendWebhooks = batchWebhookEvents((events) => {
    if (!this.config) {
      return
    }
    const promise = dispatchWebhookEvents({
      endpoints: this.webhooks,
      appKey: this.config.key,
      appSecret: this.config.secret,
      events,
      // The error names the endpoint without its query (a token there stays out of logs).
      onError: (err) => {
        console.error('[Webhook Dispatch Error]', err)
      },
    })
    this.ctx.waitUntil(promise)
  })

  private toPolicy(config: App): AppPolicy {
    return {
      key: config.key,
      secret: config.secret,
      enableClientEvents: config.enable_client_events,
      // The state's JSON size; structured clone, which the limit measures, differs a little.
      maxSessionBytes: MAX_ATTACHMENT_BYTES - 512,
    }
  }
}
