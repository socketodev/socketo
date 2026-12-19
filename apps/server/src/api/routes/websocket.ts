import { createErrorMessage, serializeMessage } from '@socketo/core'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

import { getAppConfig } from '@/app-config'
import { CONFIG_HEADER } from '@/durable-objects/server'
import { serverStub } from '@/durable-objects/server-stub'
import type { HonoContext } from '@/types'

const app = new Hono<HonoContext>()

function rejectWs(code: number, message: string): Response {
  const [client, server] = Object.values(new WebSocketPair())
  server.accept()
  server.send(serializeMessage(createErrorMessage(code, message)))
  server.close(code, message)
  return new Response(null, { status: 101, webSocket: client })
}

app.get('/:key', async (c) => {
  const header = c.req.header('Upgrade')
  if (!header || header.toLowerCase() !== 'websocket') {
    throw new HTTPException(400, {
      message: 'Upgrade header missing or invalid',
    })
  }

  const protocol = c.req.query('protocol')
  if (!protocol) {
    return rejectWs(4008, 'No protocol version supplied')
  }
  if (protocol !== '7') {
    return rejectWs(4007, 'Unsupported protocol version')
  }

  const config = await getAppConfig(c.env, c.req.param('key') || '')
  if (!config) {
    return rejectWs(4001, 'Application does not exist')
  }

  // The DO takes the app's config from the request, not from the DatabaseDO.
  const headers = new Headers(c.req.raw.headers)
  headers.set(CONFIG_HEADER, JSON.stringify(config))
  return serverStub(c.env, config).fetch(new Request(c.req.raw, { headers }))
})

export { app as webSocketRouter }
