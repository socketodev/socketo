export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | Array<JsonValue>
export type JsonObject = { [key: string]: JsonValue }
export type UserInfo = JsonObject

export type AppPolicy = {
  key: string
  secret: string
  enableClientEvents: boolean
  // The largest a connection's state (its SessionState as JSON) may grow, for a server that keeps
  // it per socket in limited room (a Durable Object attachment). A subscribe or signin that would
  // pass it is refused with a pusher:error; none when unset.
  maxSessionBytes?: number
}

export type RealtimeConnection = {
  id: string
  send(message: string): void
  close(code?: number, reason?: string): void
  // Keeps the session's state across restarts (a Durable Object's socket attachment); called only
  // when the state changes. A server that never restarts leaves it out. false: it could not keep
  // it and closed the socket, so the change is not made.
  save?(state: SessionState): boolean | void
}

// What restore() needs to rebuild a socket's session. Compact for a Durable Object attachment
// (16 KiB): presence infos are listed once in `infos` and referenced by index.
export type SessionState = {
  id: string
  // Non-presence channels.
  channels: Array<string>
  user?: [userId: string, info: UserInfo]
  presence?: Array<[channel: string, userId: string, info: number]>
  infos?: Array<UserInfo>
}

export type SocketSummary = {
  id: string
  channels: Array<string>
  userId?: string
}

export type PresenceData = {
  presence: {
    ids: Array<string>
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

// Called synchronously, after the change; errors are ignored. Slow work (webhooks) belongs in the
// server's background (a Durable Object's waitUntil).
export type RealtimeHooks = {
  onChannelOccupied?: (channel: string) => void
  onChannelVacated?: (channel: string) => void
  onMemberAdded?: (channel: string, userId: string) => void
  onMemberRemoved?: (channel: string, userId: string) => void
  // data is the event's data as sent, a string.
  onClientEvent?: (event: BroadcastEvent) => void
  // A connection signed in, by pusher:signin or signInVerified; not on restore().
  onSignin?: (userId: string, socketId: string) => void
}

export type EventPayload = {
  name: string
  data: JsonValue
  channel?: string
  channels?: Array<string>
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
  events: Array<WebhookEvent>
}

export type WebhookEndpointConfig = {
  id?: string
  url: string
  events: Array<string>
  isEnabled?: boolean
}

export type DispatchWebhookOptions = {
  endpoints: Array<WebhookEndpointConfig>
  appKey: string
  appSecret: string
  // Sent together, in one request per endpoint with the events it subscribed to (Pusher batches them too).
  events: Array<WebhookEvent>
  fetchFn?: typeof fetch
  timeoutMs?: number
  onError?: (error: Error, endpoint: WebhookEndpointConfig) => void
}
