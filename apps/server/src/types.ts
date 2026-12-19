import {
  isStringValue,
  type JsonObject,
  type JsonValue,
  type SessionState,
} from '@socketo/core'
import type { Context } from 'hono'
import type { ServerDO } from './durable-objects/server'

export type HonoContext = Context & {
  Bindings: Env
  Variables: {
    app: {
      key: string
      secret: string
      stub: DurableObjectStub<ServerDO>
    }
  }
}

export type PusherMessage = {
  event: string
  data: JsonValue
  channel?: string
}

export type ParsedUserData = {
  id: string
  user_info?: JsonObject
}

export type PresenceData = {
  presence: {
    ids: string[]
    hash: Record<string, JsonObject>
    count: number
  }
}

export type SigninData = {
  auth?: string
  user_data?: string
}

export type SubscribeData = {
  channel: string
  auth?: string
  channel_data?: string
}

export type UnsubscribeData = {
  channel?: string
}

// A socket's attachment is its session's state (SessionState from @socketo/core).
export function isSessionState(value: unknown): value is SessionState {
  if (typeof value !== 'object' || value === null) return false
  const { id, channels } = value as { id?: unknown; channels?: unknown }
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    Array.isArray(channels) &&
    channels.every(isStringValue)
  )
}

declare global {
  interface WebSocket {
    deserializeAttachment(): unknown
    serializeAttachment(data: SessionState): void
  }
}
