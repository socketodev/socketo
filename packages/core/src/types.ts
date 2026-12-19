import type { IncomingMessage } from './messages'

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[]
export type JsonObject = { [key: string]: JsonValue }
export type UserInfo = JsonObject

export type AppPolicy = {
  key: string
  secret: string
  enableClientEvents: boolean
  // The largest a connection's state (its SessionSnapshot as JSON) may grow, for a server that keeps
  // it per socket in limited room (a Durable Object attachment). A subscribe or signin that would
  // pass it is refused with a pusher:error; none when unset.
  maxSessionBytes?: number
}

export type RealtimeConnection = {
  id: string
  send(message: string): void
  close(code?: number, reason?: string): void
}

export type SessionSnapshot = {
  id: string
  channels: string[]
  userId?: string
  userInfo?: UserInfo
  presenceUserId?: Record<string, string>
  presenceUserInfo?: Record<string, UserInfo>
}

export type PresenceData = {
  presence: {
    ids: string[]
    hash: Record<string, UserInfo>
    count: number
  }
}

export type ChannelOccupancy = {
  occupied: boolean
  user_count: number
  subscription_count: number
}

export type BroadcastEvent = {
  channel: string
  event: string
  data: JsonValue
  exceptId?: string
  userId?: string
}

export type RealtimeHooks = {
  beforeMessage?: (
    socketId: string,
    message: IncomingMessage,
  ) =>
    | RealtimeMessageGuardResult
    | undefined
    | Promise<RealtimeMessageGuardResult | undefined>
  onBroadcast?: (
    event: BroadcastEvent & { recipientCount: number },
  ) => void | Promise<void>
  onChannelOccupied?: (channel: string) => void | Promise<void>
  onChannelVacated?: (channel: string) => void | Promise<void>
  onMemberAdded?: (channel: string, userId: string) => void | Promise<void>
  onMemberRemoved?: (channel: string, userId: string) => void | Promise<void>
  onClientEvent?: (event: BroadcastEvent) => void | Promise<void>
}

export type RealtimeMessageGuardResult = {
  code: number
  message: string
}

export type EventPayload = {
  name: string
  data: JsonValue
  channel?: string
  channels?: string[]
  socket_id?: string
  info?: string
}

export type BatchEventPayload = {
  batch: Array<{
    name: string
    channel: string
    data: JsonValue
    socket_id?: string
    info?: string
  }>
}

export type ChannelAttributes = {
  subscription_count?: number
  user_count?: number
}

export type ChannelsQueryResponse = {
  channels: Record<string, ChannelAttributes>
}

export type ChannelQueryResponse = {
  occupied: boolean
  subscription_count?: number
  user_count?: number
}

export type TriggerResult = {
  recipientCount: number
  channels?: Record<string, Record<string, number>>
}

export type BatchTriggerResult = {
  batch: Array<Record<string, number>>
}

export type WebhookEvent =
  | { name: 'channel_occupied'; channel: string }
  | { name: 'channel_vacated'; channel: string }
  | { name: 'member_added'; channel: string; user_id: string }
  | { name: 'member_removed'; channel: string; user_id: string }
  | {
      name: 'client_event'
      channel: string
      event: string
      data: string
      socket_id?: string
      user_id?: string
    }

export type WebhookEventType = WebhookEvent['name']

export type WebhookPayload = {
  time_ms: number
  events: WebhookEvent[]
}

export type WebhookEndpointConfig = {
  id?: string
  url: string
  events: string[]
  isEnabled?: boolean
}

export type DispatchWebhookOptions = {
  endpoints: WebhookEndpointConfig[]
  appKey: string
  appSecret: string
  event: WebhookEvent
  fetchFn?: typeof fetch
  timeoutMs?: number
  onError?: (error: Error, endpoint: WebhookEndpointConfig) => void
}
