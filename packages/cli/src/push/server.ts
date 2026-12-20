// Socketo's push API next to the Pusher protocol, on the same port: the HTTP routes under /v1 and
// /local, and the WebSocket at /v1/apps/{appId}/ws. State lives in memory; pushes are printed and
// captured, never sent.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

import type { RealtimeNamespace } from '@socketo/core'

import { handleHttp } from './http.ts'
import type { App } from './http.ts'
import { Hub } from './hub.ts'
import type { Json } from './json.ts'
import { readPublish } from './publish.ts'
import { apiRoutes } from './routes.ts'
import { State } from './state.ts'
import type { Device } from './state.ts'

export type { App as PushApp } from './http.ts'

export interface PushServer {
  // Whether a request or upgrade belongs to the push API.
  readonly owns: (url: string | undefined) => boolean
  readonly request: (req: IncomingMessage, res: ServerResponse) => void
  readonly upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
  // The REPL's: a publish body as POST /publish takes it (throws its HttpError), and a user's devices.
  readonly publish: (body: Json) => ReadonlyArray<string>
  readonly devices: (userId: string) => ReadonlyArray<Device>
  // Ends the push API's sockets, so the HTTP server can close.
  readonly close: () => void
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
    publish: (body) =>
      readPublish(body).publications.map((publication) => {
        hub.publish(publication)
        return publication.eventId
      }),
    devices: (userId) => state.userDevices(userId),
    close: () => hub.close(),
  }
}
