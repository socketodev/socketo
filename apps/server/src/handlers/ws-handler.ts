import {
  type AppPolicy,
  dispatchWebhookEvent,
  isStringValue,
  type JsonValue,
  RealtimeNamespace,
  type WebhookEndpointConfig,
  type WebhookEvent,
} from '@socketo/core'
import type { BatchEvent, Event } from '../api/schemas/apps'
import type { App } from '../database/types'
import {
  type ConnectionManager,
  MAX_ATTACHMENT_BYTES,
} from '../managers/connection-manager'
export class WebSocketHandler {
  private namespace: RealtimeNamespace | undefined
  private webhooks: WebhookEndpointConfig[] = []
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
    webhooks: WebhookEndpointConfig[] = [],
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
    if (typeof message !== 'string') return
    this.getNamespace().receive(socketId, message)
  }

  public handleClose(ws: WebSocket) {
    const socketId = this.connections.socketId(ws)
    if (socketId) this.namespace?.disconnect(socketId)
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

  public async terminateUserConnections(userId: string) {
    await this.getNamespace().terminateUserConnections(userId)
  }

  public async sendToUser(
    userId: string,
    event: string,
    data: JsonValue,
  ): Promise<{ sent: number }> {
    return this.getNamespace().sendToUser(userId, event, data)
  }

  public getSocketCount() {
    return this.namespace?.getSocketCount() ?? this.connections.getSocketCount()
  }

  public canAcceptNewConnection(maxConnections: number) {
    if (maxConnections === -1) return true
    return this.getSocketCount() + 1 <= maxConnections
  }

  private emitWebhook(event: WebhookEvent) {
    if (!this.webhooks || this.webhooks.length === 0 || !this.config) return

    const promise = dispatchWebhookEvent({
      endpoints: this.webhooks,
      appKey: this.config.key,
      appSecret: this.config.secret,
      event,
      onError: (err, ep) => {
        console.error(
          `[Webhook Dispatch Error] Delivery to ${ep.url} failed:`,
          err,
        )
      },
    })

    this.ctx.waitUntil(promise)
  }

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
