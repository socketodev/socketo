// Socketo's push API next to the Pusher protocol, on the same port: the HTTP routes under /v1 and
// /local, and the WebSocket at /v1/apps/{appId}/ws. State lives in memory; pushes are printed and
// captured, never sent.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

import type { RealtimeNamespace } from '@socketo/core'

import { handleHttp } from './http.ts'
import type { App } from './http.ts'
import { Hub } from './hub.ts'
import { apiRoutes } from './routes.ts'
import { State } from './state.ts'

export type { App as PushApp } from './http.ts'

export interface PushServer {
  // Whether a request or upgrade belongs to the push API.
  readonly owns: (url: string | undefined) => boolean
  readonly request: (req: IncomingMessage, res: ServerResponse) => void
  readonly upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
}

// namespace: the Pusher side's, so a socket on either path gets the app's publishes.
export function createPushServer(
  app: App,
  namespace: RealtimeNamespace,
): PushServer {
  const state = new State()
  const hub = new Hub(app, state, namespace)
  return {
    owns: (url) => /^\/(v1|local)\//.test(url ?? '/'),
    request: handleHttp(apiRoutes(state, hub), app),
    upgrade: (req, socket, head) => hub.upgrade(req, socket, head),
  }
}
