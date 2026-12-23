import { generateSocketId } from '@socketo/core'
import type { RealtimeConnection, SessionState } from '@socketo/core'

import { isSessionState } from '@/types'

// Cloudflare's limit on a WebSocket attachment, serialized.
export const MAX_ATTACHMENT_BYTES = 16_384

type WebSocketUpgrade = {
  server: WebSocket
  client: WebSocket
  socketId: string
}

// The DO's hibernatable sockets. Each one's attachment holds its session's state, written only when
// the state changes (RealtimeConnection.save), so a woken DO can restore every session.
export class ConnectionManager {
  // Socket ids in memory, so a message does not deserialize the attachment to find its socket.
  private readonly ids = new WeakMap<WebSocket, string>()

  constructor(private ctx: DurableObjectState) {}

  public upgrade(): WebSocketUpgrade {
    const [server, client] = Object.values(new WebSocketPair())
    const socketId = generateSocketId()
    server.serializeAttachment({ id: socketId, channels: [] })
    this.ctx.acceptWebSocket(server)
    this.ids.set(server, socketId)
    return { server, client, socketId }
  }

  // Every open socket with its state; a socket without a valid one is closed.
  public restore(): Array<{ ws: WebSocket; state: SessionState }> {
    const restored: Array<{ ws: WebSocket; state: SessionState }> = []
    for (const ws of this.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment()
      if (isSessionState(state)) {
        this.ids.set(ws, state.id)
        restored.push({ ws, state })
        continue
      }
      try {
        ws.close(1002, 'Invalid connection state')
      } catch {
        // Already closed.
      }
    }
    return restored
  }

  public socketId(ws: WebSocket): string | undefined {
    const cached = this.ids.get(ws)
    if (cached) {
      return cached
    }
    const state = ws.deserializeAttachment()
    if (!isSessionState(state)) {
      return undefined
    }
    this.ids.set(ws, state.id)
    return state.id
  }

  public toConnection(id: string, ws: WebSocket): RealtimeConnection {
    return {
      id,
      // A failed send throws to the core, which closes the socket and drops its session.
      send: (message) => ws.send(message),
      close: (code, reason) => ws.close(code, reason),
      save: (state) => {
        try {
          ws.serializeAttachment(state)
          return true
        } catch {
          // Over the limit despite the core's budget: 4100 makes the client back off, where 4200
          // would reconnect at once and loop.
          ws.close(4100, 'Connection state too large')
          return false
        }
      },
    }
  }

  public getSocketCount() {
    return this.ctx.getWebSockets().length
  }

  public sendTo(ws: WebSocket, message: string) {
    try {
      ws.send(message)
    } catch {
      ws.close(4200, 'Send failed')
    }
  }
}
