#!/usr/bin/env node

import { parseArgs } from 'node:util'

import type { JsonValue } from '@socketo/core'
import { isStringValue, signRestRequest } from '@socketo/core'

import { startInteractiveRepl } from './repl.js'
import {
  DEFAULT_APP_ID,
  DEFAULT_APP_SECRET,
  SocketoServer,
  urlHost,
} from './worker.js'

const DEFAULT_PORT = 8787
const DEFAULT_HOST = 'localhost'

interface AuthResponse {
  auth: string
}

interface ChannelsInfoResponse {
  channels: Record<string, { subscription_count?: number; user_count?: number }>
}

interface TriggerRequestBody {
  name: string
  channel: string
  data: string
  socket_id?: string
}

interface SubscribePayload {
  channel: string
  auth?: string
  channel_data?: string
}

interface ChannelAuthRequestBody {
  socket_id: string
  channel_name: string
  channel_data?: string
}

interface ConnectionData {
  socket_id: string
}

interface PresenceDataPayload {
  presence?: { count: number; ids: Array<string> }
}

function showHelp() {
  console.log(`
Socketo - Local server: the Pusher protocol and Socketo's push API

Usage:
  socketo [command] [options]

Commands:
  start [options]                   Start the server (default when no command given)
  subscribe <channel> [options]     Subscribe to a channel and watch live events
  trigger <channel> <event> [data]  Trigger an event on a channel via REST
  info [options]                    Show server status and active channels
  sockets [options]                 Show active WebSocket connections count
  presence <channel> [options]      Show active users in a presence channel
  terminate <user_id> [options]     Terminate all connections for a user
  generate                          Generate client/server code snippets
  help                              Show this help message

Options:
  -p, --port <port>                 Port number (default: ${DEFAULT_PORT})
  -H, --host <host>                 Host address to bind (default: ${DEFAULT_HOST})
  -i, --app-id <id>                 App ID (default: ${DEFAULT_APP_ID})
  -k, --app-key <key>               Pusher App Key (default: the app ID)
  -s, --app-secret <secret>         App Secret (default: ${DEFAULT_APP_SECRET})
  -w, --webhook <url>               Outbound webhook target URL
  --webhook-url <url>               Same as --webhook
  --webhook-events <events>         Comma-separated webhook event types
  -v, --verbose                     Log detailed event payloads and socket activity
  --disable-client-events           Disable client-triggered events (client-*)
  --socket-id <id>                  Exclude socket from broadcast (trigger)
  --user-id <id>                    User ID for presence channels (subscribe)
  -h, --help                        Show this help message
`)
}

// An event's data is text, as Pusher's libraries send it.
function triggerData(value: string | undefined): string {
  if (!value) {
    return '{}'
  }
  try {
    JSON.parse(value)
  } catch {
    console.warn(
      'Warning: Could not parse data as JSON, sending as raw string.',
    )
  }
  return value
}

async function restRequest(
  host: string,
  port: number,
  path: string,
  appKey: string,
  options: {
    method?: string
    body?: string
    query?: Record<string, string>
    secret: string
  },
): Promise<Response> {
  const method = options.method ?? 'GET'
  const { queryParams } = signRestRequest({
    method,
    path,
    query: options.query,
    body: options.body,
    appKey,
    appSecret: options.secret,
  })

  try {
    return await fetch(
      `http://${host}:${port}${path}?${queryParams.toString()}`,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: options.body,
      },
    )
  } catch {
    console.error(`Error: Could not reach server at port ${port}`)
    console.error('Is the server running? Start it with: socketo start')
    process.exit(1)
  }
}

// Prints a refused request's status and body, and exits.
async function exitWithError(res: Response): Promise<never> {
  console.error(`Error: ${res.status} ${await res.text()}`)
  process.exit(1)
}

async function cmdStart(
  host: string,
  port: number,
  appId: string,
  appKey: string,
  appSecret: string,
  enableClientEvents: boolean,
  verbose: boolean,
  webhookUrl?: string,
  webhookEvents?: Array<string>,
) {
  const server = new SocketoServer({
    port,
    host,
    appId,
    appKey,
    appSecret: appSecret || undefined,
    enableClientEvents,
    verbose,
    webhookUrl,
    webhookEvents,
  })

  await server.listen()
  server.printBanner()

  if (process.stdin.isTTY) {
    startInteractiveRepl(server)
  }

  const shutDown = async () => {
    await server.close()
    process.exit(0)
  }
  const onSignal = () => {
    void shutDown()
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
}

async function cmdSubscribe(
  channel: string,
  host: string,
  port: number,
  appKey: string,
  appSecret: string,
  userId: string,
) {
  if (!channel) {
    console.error('Error: Channel name is required')
    console.log('Usage: socketo subscribe <channel>')
    process.exit(1)
  }

  const ws = new WebSocket(`ws://${host}:${port}/app/${appKey}?protocol=7`)

  ws.addEventListener('open', () => {
    console.log(`  Connected to ws://${host}:${port}`)
  })

  const onMessage = async (event: MessageEvent) => {
    try {
      // SAFETY: Pusher WebSocket incoming protocol frame format.
      const msg = JSON.parse(String(event.data)) as {
        event: string
        channel?: string
        data?: JsonValue
        user_id?: string
      }
      const timeStr = new Date().toLocaleTimeString()

      if (msg.event === 'pusher:connection_established') {
        // SAFETY: pusher:connection_established data payload conforms to ConnectionData format.
        const connData = (
          isStringValue(msg.data) ? JSON.parse(msg.data) : msg.data
        ) as ConnectionData
        const socketId = connData.socket_id

        const channelData = channel.startsWith('presence-')
          ? JSON.stringify({ user_id: userId, user_info: { name: userId } })
          : undefined

        const subscribePayload: SubscribePayload = { channel }

        if (channel.startsWith('private-') || channel.startsWith('presence-')) {
          const authBody: ChannelAuthRequestBody = {
            socket_id: socketId,
            channel_name: channel,
          }
          if (channelData) {
            authBody.channel_data = channelData
          }

          const res = await restRequest(
            host,
            port,
            `/apps/${appKey}/auth`,
            appKey,
            {
              method: 'POST',
              body: JSON.stringify(authBody),
              secret: appSecret,
            },
          )
          if (!res.ok) {
            console.error(`Error: Auth failed (${res.status})`)
            ws.close()
            process.exit(1)
          }
          // SAFETY: /apps/:id/auth endpoint returns AuthResponse on success.
          const authRes = (await res.json()) as AuthResponse
          subscribePayload.auth = authRes.auth
        }

        if (channelData) {
          subscribePayload.channel_data = channelData
        }

        ws.send(
          JSON.stringify({
            event: 'pusher:subscribe',
            data: subscribePayload,
          }),
        )
        console.log(`  Subscribed to ${channel}`)
        console.log('  Waiting for events...\n')
        return
      }

      if (msg.event === 'pusher_internal:subscription_succeeded') {
        // SAFETY: subscription_succeeded data payload conforms to PresenceDataPayload structure.
        const rawData = (
          isStringValue(msg.data) ? JSON.parse(msg.data) : msg.data
        ) as PresenceDataPayload
        if (rawData?.presence) {
          console.log(
            `  Presence: ${rawData.presence.count} member(s), IDs: ${rawData.presence.ids.join(', ')}`,
          )
        }
        return
      }

      if (msg.event === 'pusher:pong') {
        return
      }

      const dataStr = isStringValue(msg.data)
        ? msg.data
        : JSON.stringify(msg.data ?? {})
      const userStr = msg.user_id ? ` [user: ${msg.user_id}]` : ''
      const chStr =
        msg.channel && msg.channel !== channel ? ` (${msg.channel})` : ''

      console.log(`  ${timeStr}  ${msg.event}${chStr}${userStr}`)
      console.log(`           ${dataStr}\n`)
    } catch {
      console.log(`  ${event.data}`)
    }
  }
  ws.addEventListener('message', (event) => {
    void onMessage(event)
  })

  ws.addEventListener('error', () => {
    console.error(`Error: Could not connect to ws://${host}:${port}`)
    console.error('Is the server running? Start it with: socketo start')
    process.exit(1)
  })

  ws.addEventListener('close', () => process.exit(0))
  process.on('SIGINT', () => {
    ws.close()
    process.exit(0)
  })
}

async function cmdTrigger(
  channel: string,
  eventName: string,
  rawData: string | undefined,
  host: string,
  port: number,
  appKey: string,
  socketId: string | undefined,
  appSecret: string,
) {
  if (!channel || !eventName) {
    console.error('Error: Channel name and event name are required')
    console.log('Usage: socketo trigger <channel> <event> [data]')
    process.exit(1)
  }

  const data = triggerData(rawData)
  const body: TriggerRequestBody = { name: eventName, channel, data }
  if (socketId) {
    body.socket_id = socketId
  }

  const res = await restRequest(host, port, `/apps/${appKey}/events`, appKey, {
    method: 'POST',
    body: JSON.stringify(body),
    secret: appSecret,
  })

  if (!res.ok) {
    await exitWithError(res)
  }
  console.log(`  Event '${eventName}' sent to ${channel}`)
}

async function cmdInfo(
  host: string,
  port: number,
  appKey: string,
  appSecret: string,
) {
  const res = await restRequest(
    host,
    port,
    `/apps/${appKey}/channels`,
    appKey,
    {
      query: { info: 'subscription_count' },
      secret: appSecret,
    },
  )
  if (!res.ok) {
    await exitWithError(res)
  }

  // SAFETY: Channels query response returns ChannelsInfoResponse JSON structure.
  const body = (await res.json()) as ChannelsInfoResponse
  const channels = Object.keys(body.channels || {})

  // A presence channel has a user_count instead, given only for a presence- prefix.
  let presence: ChannelsInfoResponse['channels'] = {}
  if (channels.some((channel) => channel.startsWith('presence-'))) {
    const members = await restRequest(
      host,
      port,
      `/apps/${appKey}/channels`,
      appKey,
      {
        query: { info: 'user_count', filter_by_prefix: 'presence-' },
        secret: appSecret,
      },
    )
    if (!members.ok) {
      await exitWithError(members)
    }
    // SAFETY: the same response as above, with user_count.
    presence = ((await members.json()) as ChannelsInfoResponse).channels
  }

  console.log(`
  Server: ws://${host}:${port}
  App key: ${appKey}
  Channels: ${channels.length}
`)

  if (channels.length > 0) {
    console.log('  Active Channels:')
    for (const ch of channels) {
      if (ch.startsWith('presence-')) {
        console.log(
          `    👥 ${ch}  (${presence[ch]?.user_count ?? 0} member(s))`,
        )
        continue
      }
      const prefix = ch.startsWith('private-') ? '🔒' : '📡'
      const count = body.channels[ch]?.subscription_count ?? 0
      console.log(`    ${prefix} ${ch}  (${count} subscriber(s))`)
    }
  } else {
    console.log('  No active channels.')
  }
  console.log('')
}

async function cmdSockets(
  host: string,
  port: number,
  appKey: string,
  appSecret: string,
) {
  const res = await restRequest(host, port, `/apps/${appKey}/sockets`, appKey, {
    secret: appSecret,
  })
  if (!res.ok) {
    await exitWithError(res)
  }

  // SAFETY: /apps/:id/sockets endpoint returns { sockets: number } JSON structure.
  const body = (await res.json()) as { sockets: number }
  console.log(`
  Active Sockets: ${body.sockets}
`)
}

async function cmdPresence(
  channel: string | undefined,
  host: string,
  port: number,
  appKey: string,
  appSecret: string,
) {
  if (!channel) {
    console.error('Error: Channel name is required')
    console.log('Usage: socketo presence <presence-channel>')
    process.exit(1)
  }
  if (!channel.startsWith('presence-')) {
    console.error('Error: Presence channel name must start with presence-')
    process.exit(1)
  }

  const res = await restRequest(
    host,
    port,
    `/apps/${appKey}/channels/${encodeURIComponent(channel)}/users`,
    appKey,
    { secret: appSecret },
  )
  if (!res.ok) {
    await exitWithError(res)
  }

  // SAFETY: Presence users endpoint returns { users: Array<{ id: string }> } format.
  const body = (await res.json()) as { users: Array<{ id: string }> }
  const users = body.users || []
  console.log(`
  Presence Members for '${channel}' (${users.length}):
`)
  if (users.length > 0) {
    for (const u of users) {
      console.log(`    👤 ${u.id}`)
    }
  } else {
    console.log('    No active members.')
  }
  console.log('')
}

async function cmdTerminate(
  userId: string | undefined,
  host: string,
  port: number,
  appKey: string,
  appSecret: string,
) {
  if (!userId) {
    console.error('Error: User ID is required')
    console.log('Usage: socketo terminate <user_id>')
    process.exit(1)
  }

  const res = await restRequest(
    host,
    port,
    `/apps/${appKey}/users/${encodeURIComponent(userId)}/terminate_connections`,
    appKey,
    { method: 'POST', secret: appSecret },
  )
  if (!res.ok) {
    await exitWithError(res)
  }
  console.log(`  Terminated all connections for user '${userId}'`)
}

function cmdGenerate(
  host: string,
  port: number,
  app: { appId: string; appKey: string; appSecret: string },
) {
  const { appId, appKey, appSecret } = app
  console.log(`
// ── Client (pusher-js) ──
import Pusher from 'pusher-js'

const pusher = new Pusher('${appKey}', {
  wsHost: '${host}',
  wsPort: ${port},
  forceTLS: false,
  enabledTransports: ['ws'],
  cluster: 'local',
})

pusher.connection.bind('connected', () => {
  console.log('Connected! Socket ID:', pusher.connection.socket_id)
  const channel = pusher.subscribe('my-channel')
  channel.bind('my-event', (data: unknown) => {
    console.log('Received:', data)
  })
})

// ── Server (pusher) ──
import Pusher from 'pusher'

const server = new Pusher({
  appId: '${appId}',
  key: '${appKey}',
  secret: '${appSecret}',
  host: '${host}:${port}',
  useTLS: false,
})

server.trigger('my-channel', 'my-event', { hello: 'world' })
`)
}

// --- Main CLI Entrypoint ---

function parseCommandLine() {
  try {
    return parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        host: { type: 'string', short: 'H' },
        port: { type: 'string', short: 'p' },
        'app-id': { type: 'string', short: 'i' },
        'app-key': { type: 'string', short: 'k' },
        'app-secret': { type: 'string', short: 's' },
        webhook: { type: 'string', short: 'w' },
        'webhook-url': { type: 'string' },
        'webhook-events': { type: 'string' },
        'socket-id': { type: 'string' },
        'user-id': { type: 'string' },
        'disable-client-events': { type: 'boolean' },
        verbose: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
    })
  } catch (error) {
    // An unknown option, or one without its value.
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    )
    console.error('See the options with: socketo help')
    process.exit(1)
  }
}

const parsed = parseCommandLine()

const rawCommand = parsed.positionals[0]
const host = isStringValue(parsed.values.host)
  ? parsed.values.host
  : DEFAULT_HOST
const port = isStringValue(parsed.values.port)
  ? Number.parseInt(parsed.values.port, 10)
  : DEFAULT_PORT
const appId = isStringValue(parsed.values['app-id'])
  ? parsed.values['app-id']
  : process.env.SOCKETO_APP_ID || DEFAULT_APP_ID
const appKey = isStringValue(parsed.values['app-key'])
  ? parsed.values['app-key']
  : process.env.SOCKETO_APP_KEY || appId
const appSecret = isStringValue(parsed.values['app-secret'])
  ? parsed.values['app-secret']
  : process.env.SOCKETO_APP_SECRET || DEFAULT_APP_SECRET
const webhookUrl = isStringValue(parsed.values.webhook)
  ? parsed.values.webhook
  : isStringValue(parsed.values['webhook-url'])
    ? parsed.values['webhook-url']
    : process.env.SOCKETO_WEBHOOK_URL || undefined
const rawWebhookEvents = isStringValue(parsed.values['webhook-events'])
  ? parsed.values['webhook-events']
  : process.env.SOCKETO_WEBHOOK_EVENTS || undefined
const webhookEvents = rawWebhookEvents
  ? rawWebhookEvents
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : undefined
const socketId = isStringValue(parsed.values['socket-id'])
  ? parsed.values['socket-id']
  : undefined
const userId = isStringValue(parsed.values['user-id'])
  ? parsed.values['user-id']
  : 'user-1'
const enableClientEvents = parsed.values['disable-client-events'] !== true
const verbose = parsed.values.verbose === true

if (parsed.values.help || rawCommand === 'help') {
  showHelp()
  process.exit(0)
}

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`Error: Invalid port '${String(parsed.values.port)}'`)
  process.exit(1)
}

// The address client commands reach the server on.
const clientHost = urlHost(host)
const command = rawCommand ?? 'start'

switch (command) {
  case 'start':
    try {
      await cmdStart(
        host,
        port,
        appId,
        appKey,
        appSecret,
        enableClientEvents,
        verbose,
        webhookUrl,
        webhookEvents,
      )
    } catch (error) {
      console.error(
        `Error: ${error instanceof Error ? error.message : String(error)}`,
      )
      process.exit(1)
    }
    break
  case 'subscribe':
    await cmdSubscribe(
      parsed.positionals[1] || '',
      clientHost,
      port,
      appKey,
      appSecret,
      userId,
    )
    break
  case 'trigger':
    await cmdTrigger(
      parsed.positionals[1] || '',
      parsed.positionals[2] || '',
      parsed.positionals[3],
      clientHost,
      port,
      appKey,
      socketId,
      appSecret,
    )
    break
  case 'info':
    await cmdInfo(clientHost, port, appKey, appSecret)
    break
  case 'sockets':
    await cmdSockets(clientHost, port, appKey, appSecret)
    break
  case 'presence':
    await cmdPresence(
      parsed.positionals[1],
      clientHost,
      port,
      appKey,
      appSecret,
    )
    break
  case 'terminate':
    await cmdTerminate(
      parsed.positionals[1],
      clientHost,
      port,
      appKey,
      appSecret,
    )
    break
  case 'generate':
    cmdGenerate(clientHost, port, { appId, appKey, appSecret })
    break
  default:
    console.error(`Error: Unknown command '${command}'`)
    showHelp()
    process.exit(1)
}
