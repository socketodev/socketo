import { isStringValue, type SessionState } from '@socketo/core'
import type { Context } from 'hono'

import type { AppConfig } from './database/types'
import type { ServerDO } from './durable-objects/server'

export type HonoContext = Context & {
  Bindings: Env
  Variables: {
    app: {
      key: string
      secret: string
      config: AppConfig
      stub: DurableObjectStub<ServerDO>
    }
  }
}

// A socket's attachment is its session's state (SessionState from @socketo/core). The parser at
// the attachment boundary: a socket accepted by an older deploy may hold another shape.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- this is the parser
export function isSessionState(value: unknown): value is SessionState {
  if (typeof value !== 'object' || value === null) return false
  // SAFETY: an object; each field is checked below.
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
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- the platform's; isSessionState parses it
    deserializeAttachment(): unknown
    serializeAttachment(data: SessionState): void
  }
}
