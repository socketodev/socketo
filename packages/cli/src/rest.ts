// The Pusher HTTP API (channels, events, users, auth) of the local server, on Hono.

import { createHmac } from 'node:crypto'

import {
  invalidInfoAttribute,
  isStringValue,
  type JsonValue,
  verifyRestAuth,
} from '@socketo/core'
import { Hono } from 'hono'
import { cors } from 'hono/cors'

import type { SocketoServer } from './worker.ts'

// Pusher's limits, so an event that passes here also passes on a hosted server.
const BATCH_LIMIT = 10
const CHANNEL_LIMIT = 100
const MAX_DATA_BYTES = 10_240

function dataTooLarge(data: JsonValue | undefined): boolean {
  const text = isStringValue(data) ? data : JSON.stringify(data ?? {})
  return Buffer.byteLength(text) > MAX_DATA_BYTES
}

function ts(): string {
  return new Date().toISOString().slice(11, 19)
}

type HonoEnv = {
  Variables: {
    parsedBody: unknown
  }
}

interface AuthResponseBody {
  auth: string
  channel_data?: string
}

interface AuthRequestBody {
  socket_id?: string
  channel_name?: string
  channel_data?: string
}

interface TriggerRequestBody {
  name?: string
  channels?: string[]
  channel?: string
  data?: JsonValue
  socket_id?: string
  info?: string
}

interface BatchEventItem {
  name?: string
  channel?: string
  channels?: string[]
  data?: JsonValue
  socket_id?: string
  info?: string
}

interface BatchRequestBody {
  batch?: BatchEventItem[]
}

export function createRestApp(server: SocketoServer): Hono<HonoEnv> {
  const namespace = server.getNamespace()
  const app = new Hono<HonoEnv>()
  const appKey = server.appKey
  const secret = server.appSecret

  app.use('*', cors())

  // REST Auth Middleware
  app.use('/apps/:id/*', async (c, next) => {
    const appIdParam = c.req.param('id')
    if (
      appKey !== '*' &&
      appIdParam !== server.appKey &&
      appIdParam !== server.appId
    ) {
      return c.json({ error: 'Invalid app key' }, 403)
    }

    const url = new URL(c.req.url)
    let rawBody: string | undefined
    if (['POST', 'PUT', 'PATCH'].includes(c.req.method)) {
      const text = await c.req.text()
      rawBody = text || url.searchParams.has('body_md5') ? text : undefined
    }

    const authKey = url.searchParams.get('auth_key')
    const targetAppKey =
      authKey === server.appId || authKey === server.appKey
        ? authKey
        : server.appKey

    const isValid = verifyRestAuth({
      method: c.req.method,
      path: url.pathname,
      query: url.searchParams,
      body: rawBody,
      appKey: targetAppKey,
      appSecret: secret,
    })

    if (!isValid) {
      return c.json({ error: 'Invalid auth signature' }, 401)
    }

    if (rawBody !== undefined) {
      try {
        const parsed = rawBody ? JSON.parse(rawBody) : {}
        c.set('parsedBody', parsed)
      } catch {
        return c.json({ error: 'Invalid request body' }, 400)
      }
    }

    await next()
  })

  // Sockets metric
  app.get('/apps/:id/sockets', (c) => {
    return c.json({ sockets: namespace.getSocketCount() })
  })

  // Auth endpoint for private/presence channels
  app.post('/apps/:id/auth', (c) => {
    // SAFETY: parsedBody is populated by body parsing middleware and validated structurally below.
    const body = (c.get('parsedBody') ?? {}) as AuthRequestBody
    const { socket_id, channel_name, channel_data } = body

    if (!socket_id || !channel_name) {
      return c.json({ error: 'Invalid payload' }, 400)
    }

    const signString = channel_data
      ? `${socket_id}:${channel_name}:${channel_data}`
      : `${socket_id}:${channel_name}`

    const signature = createHmac('sha256', secret)
      .update(signString)
      .digest('hex')

    const auth = `${appKey}:${signature}`

    const res: AuthResponseBody = { auth }
    if (channel_data !== undefined) res.channel_data = channel_data

    return c.json(res)
  })

  // Single / Multi-channel Events Trigger
  app.post('/apps/:id/events', async (c) => {
    // SAFETY: parsedBody is populated by body parsing middleware and validated structurally below.
    const body = (c.get('parsedBody') ?? {}) as TriggerRequestBody
    const { name, channels, channel, data, socket_id, info } = body

    if (channel && channels) {
      return c.json({ error: 'Cannot provide both channel and channels' }, 400)
    }

    const chanList = channels ?? (channel ? [channel] : [])
    if (!name || chanList.length === 0) {
      return c.json({ error: 'Invalid payload' }, 400)
    }
    if (channels && channels.length === 0) {
      return c.json({ error: 'At least one channel must be specified' }, 400)
    }
    if (chanList.length > CHANNEL_LIMIT) {
      return c.json(
        { error: `Cannot trigger on more than ${CHANNEL_LIMIT} channels` },
        400,
      )
    }
    if (dataTooLarge(data)) {
      return c.json({ error: `Data is over ${MAX_DATA_BYTES} bytes` }, 400)
    }

    const invalidAttr = invalidInfoAttribute(info)
    if (invalidAttr) {
      return c.json({ error: `Invalid info attribute: ${invalidAttr}` }, 400)
    }

    const result = await namespace.trigger({
      name,
      channels: chanList,
      data: data ?? {},
      socket_id,
      info,
    })

    if (server.verbose) {
      server.log(
        `[${ts()}] trigger    ${name} → ${chanList.join(', ')}`,
        data ?? '',
      )
    } else {
      server.log(`[${ts()}] trigger    ${name} → ${chanList.join(', ')}`)
    }

    if (result.channels) {
      return c.json({ channels: result.channels })
    }

    return c.json({})
  })

  // Batch Events Trigger
  app.post('/apps/:id/batch_events', async (c) => {
    // SAFETY: parsedBody is populated by body parsing middleware and validated structurally below.
    const body = (c.get('parsedBody') ?? {}) as BatchRequestBody
    const batch = body.batch

    if (!batch || !Array.isArray(batch)) {
      return c.json({ error: 'Batch must be an array' }, 400)
    }
    if (batch.length === 0) {
      return c.json({ error: 'Batch cannot be empty' }, 400)
    }
    if (batch.length > BATCH_LIMIT) {
      return c.json(
        { error: `Batch size cannot exceed ${BATCH_LIMIT} events` },
        400,
      )
    }

    for (const event of batch) {
      if (!event.name) {
        return c.json({ error: 'Every event in batch requires a name' }, 400)
      }
      if (!event.channel) {
        return c.json({ error: 'Every event in batch requires a channel' }, 400)
      }
      if (event.channels) {
        return c.json(
          { error: 'Batch events only support single channel' },
          400,
        )
      }
      const invalidAttr = invalidInfoAttribute(event.info)
      if (invalidAttr) {
        return c.json({ error: `Invalid info attribute: ${invalidAttr}` }, 400)
      }
      if (dataTooLarge(event.data)) {
        return c.json({ error: `Data is over ${MAX_DATA_BYTES} bytes` }, 400)
      }
    }

    const result = await namespace.triggerBatch({
      batch: batch
        .filter(
          (item): item is typeof item & { name: string; channel: string } =>
            Boolean(item.name && item.channel),
        )
        .map((item) => ({
          name: item.name,
          channel: item.channel,
          data: item.data ?? {},
          socket_id: item.socket_id,
          info: item.info,
        })),
    })

    if (server.verbose) {
      for (const event of batch) {
        server.log(
          `[${ts()}] batch      ${event.name} → ${event.channel}`,
          event.data ?? '',
        )
      }
    } else {
      for (const event of batch) {
        server.log(`[${ts()}] batch      ${event.name} → ${event.channel}`)
      }
    }

    return c.json(result)
  })

  // List channels
  app.get('/apps/:id/channels', (c) => {
    const prefix = c.req.query('filter_by_prefix')
    const info = c.req.query('info')
    const infoAttrs = info ? info.split(',').map((s) => s.trim()) : []

    const invalidAttr = invalidInfoAttribute(info)
    if (invalidAttr) {
      return c.json({ error: `Invalid info attribute: ${invalidAttr}` }, 400)
    }
    if (infoAttrs.includes('user_count') && !prefix?.startsWith('presence-')) {
      return c.json(
        {
          error:
            'user_count requires a filter_by_prefix starting with presence- or individual presence channel query',
        },
        400,
      )
    }

    const result = namespace.queryChannels({
      filterByPrefix: prefix,
      info,
    })
    return c.json(result)
  })

  // Get channel info
  app.get('/apps/:id/channels/:name', (c) => {
    const channel = c.req.param('name')
    const info = c.req.query('info')
    const infoAttrs = info ? info.split(',').map((s) => s.trim()) : []

    const invalidAttr = invalidInfoAttribute(info)
    if (invalidAttr) {
      return c.json({ error: `Invalid info attribute: ${invalidAttr}` }, 400)
    }
    if (infoAttrs.includes('user_count') && !channel.startsWith('presence-')) {
      return c.json(
        { error: 'user_count is only available for presence channels' },
        400,
      )
    }
    if (
      infoAttrs.includes('subscription_count') &&
      channel.startsWith('presence-')
    ) {
      return c.json(
        {
          error:
            'subscription_count cannot be queried on presence channels (use user_count instead)',
        },
        400,
      )
    }

    const result = namespace.queryChannel(channel, { info })
    if (!result) {
      return c.json({ occupied: false })
    }

    return c.json(result)
  })

  // Get presence channel users
  app.get('/apps/:id/channels/:name/users', (c) => {
    const channel = c.req.param('name')

    if (!channel.startsWith('presence-')) {
      return c.json(
        { error: 'Users endpoint is only available for presence channels' },
        400,
      )
    }

    const users = namespace.queryChannelUsers(channel)
    return c.json({ users: users ?? [] })
  })

  // Terminate user connections
  app.post('/apps/:id/users/:user_id/terminate_connections', async (c) => {
    const userId = c.req.param('user_id')
    await namespace.terminateUserConnections(userId)
    return c.json({})
  })

  // Send event directly to user
  app.post('/apps/:id/users/:user_id/events', async (c) => {
    const userId = c.req.param('user_id')
    // SAFETY: parsedBody is populated by REST auth middleware as JsonRecord.
    const body = (c.get('parsedBody') ?? {}) as {
      name?: string
      data?: unknown
    }
    if (!isStringValue(body.name)) {
      return c.json({ error: 'Event name is required' }, 400)
    }

    // SAFETY: body conforms to JsonRecord and data defaults to empty object.
    await namespace.sendToUser(userId, body.name, (body.data ?? {}) as never)
    return c.json({})
  })

  return app
}
