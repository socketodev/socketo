import readline from 'node:readline'

import type { JsonValue } from '@socketo/core'

import { HttpError } from './push/http.ts'
import { urlHost } from './worker.js'
import type { SocketoServer } from './worker.js'

const DIM = '\u001b[2m'
const GREEN = '\u001b[32m'
// Primary brand color: oklch(60% .118 184.704) -> rgb(0, 150, 137)
const PRIMARY = '\u001b[38;2;0;150;137m'
const PRIMARY_BOLD = '\u001b[1;38;2;0;150;137m'
const YELLOW = '\u001b[33m'
const RED = '\u001b[31m'
const RESET = '\u001b[0m'

export interface CommandDef {
  name: string
  aliases: Array<string>
  usage: string
  description: string
}

export const COMMANDS: Array<CommandDef> = [
  {
    name: '/trigger',
    aliases: ['/t', '/event'],
    usage: '/trigger <channel> <event> [data]',
    description: 'Trigger an event to a channel (JSON or raw string)',
  },
  {
    name: '/publish',
    aliases: ['/pub'],
    usage: '/publish <user_id|#topic> <event> [json_data]',
    description:
      "Publish with the push API: live to a connected user, else printed as a push to the user's devices",
  },
  {
    name: '/token',
    aliases: [],
    usage: '/token <user_id>',
    description: 'Sign a user token (one hour) for /v1/apps/{appId}/ws',
  },
  {
    name: '/devices',
    aliases: ['/d'],
    usage: '/devices <user_id>',
    description: "List a user's registered devices",
  },
  {
    name: '/channels',
    aliases: ['/c', '/list'],
    usage: '/channels',
    description: 'List all active channels with subscriber counts',
  },
  {
    name: '/presence',
    aliases: ['/p'],
    usage: '/presence <channel>',
    description: 'Show active users in a presence channel',
  },
  {
    name: '/sockets',
    aliases: ['/s'],
    usage: '/sockets',
    description: 'Show active WebSocket connections and their channels',
  },
  {
    name: '/terminate',
    aliases: ['/kick'],
    usage: '/terminate <user_id>',
    description: 'Terminate all connections for a user',
  },
  {
    name: '/info',
    aliases: ['/status', '/i'],
    usage: '/info',
    description: 'Show server status, active connections, and uptime',
  },
  {
    name: '/verbose',
    aliases: ['/v'],
    usage: '/verbose',
    description: 'Toggle live verbose payload logging on / off',
  },
  {
    name: '/clear',
    aliases: ['/cls'],
    usage: '/clear',
    description: 'Clear the terminal screen',
  },
  {
    name: '/help',
    aliases: ['/h', '/?'],
    usage: '/help',
    description: 'Show available interactive commands',
  },
  {
    name: '/quit',
    aliases: ['/q'],
    usage: '/quit',
    description: 'Stop server and exit',
  },
]

function printHelp() {
  console.log(`
${PRIMARY_BOLD}Interactive Commands (Type / to filter, Tab to complete):${RESET}`)
  for (const cmd of COMMANDS) {
    const aliasStr =
      cmd.aliases.length > 0 ? `${DIM}(${cmd.aliases.join(', ')})${RESET}` : ''
    console.log(`  ${PRIMARY}${cmd.usage.padEnd(36)}${RESET} ${aliasStr}`)
    console.log(`    ${DIM}${cmd.description}${RESET}`)
  }
  console.log('')
}

function parseData(raw: string | undefined): JsonValue {
  if (!raw) {
    return {}
  }
  try {
    // SAFETY: JSON.parse on arbitrary string parses valid JSON conforming to JsonValue.
    return JSON.parse(raw) as JsonValue
  } catch {
    return raw
  }
}

async function handleTrigger(server: SocketoServer, args: Array<string>) {
  const channel = args[0]
  const eventName = args[1]
  const rawData = args.slice(2).join(' ')

  if (!channel || !eventName) {
    console.log(`${RED}Usage: /trigger <channel> <event> [json_data]${RESET}`)
    console.log(
      `${DIM}Example: /trigger my-channel my-event {"hello": "world"}${RESET}`,
    )
    return
  }

  const data = parseData(rawData)
  try {
    const recipients = await server.broadcast(channel, eventName, data)
    console.log(
      `${GREEN}✔ Event '${eventName}' sent to '${channel}' (${recipients} recipient(s))${RESET}`,
    )
  } catch (error) {
    console.log(`${RED}Failed to trigger event: ${error}${RESET}`)
  }
}

function handlePublish(server: SocketoServer, args: Array<string>) {
  const target = args[0]
  const event = args[1]
  if (!target || !event) {
    console.log(
      `${RED}Usage: /publish <user_id|#topic> <event> [json_data]${RESET}`,
    )
    console.log(
      `${DIM}Example: /publish u_123 order.shipped {"orderId": "o_1"}${RESET}`,
    )
    return
  }
  const data = parseData(args.slice(2).join(' '))
  const to = target.startsWith('#')
    ? { topic: target.slice(1) }
    : { userId: target }
  try {
    // With a push, so a user who is not connected shows what their phones would get.
    const [eventId] = server.publishPush({
      to,
      event,
      data,
      push: { title: event, body: JSON.stringify(data) },
    })
    console.log(
      `${GREEN}✔ Published '${event}' to ${target} (${eventId})${RESET}`,
    )
  } catch (error) {
    // An HttpError names the field: data: Expected an object.
    const path =
      error instanceof HttpError ? error.errors[0]?.path?.join('.') : undefined
    const message = error instanceof Error ? error.message : String(error)
    console.log(
      `${RED}Failed to publish: ${path ? `${path}: ` : ''}${message}${RESET}`,
    )
  }
}

function handleToken(server: SocketoServer, userId: string | undefined) {
  if (!userId) {
    console.log(`${RED}Usage: /token <user_id>${RESET}`)
    return
  }
  const token = server.createUserToken(userId)
  console.log(token)
  console.log(
    `${DIM}ws://localhost:${server.port}/v1/apps/${server.appId}/ws?protocol=7&token=${token}${RESET}`,
  )
}

function handleDevices(server: SocketoServer, userId: string | undefined) {
  if (!userId) {
    console.log(`${RED}Usage: /devices <user_id>${RESET}`)
    return
  }
  const devices = server.userDevices(userId)
  if (devices.length === 0) {
    console.log(`${DIM}No devices for '${userId}'.${RESET}`)
    return
  }
  console.log(
    `${PRIMARY_BOLD}Devices of '${userId}' (${devices.length}):${RESET}`,
  )
  for (const d of devices) {
    console.log(
      `  📱 ${d.deviceId} ${d.platform} ${d.provider}${d.sandbox ? ' sandbox' : ''}`,
    )
  }
}

function handleChannels(server: SocketoServer) {
  const channels = server.getChannelsInfo()
  if (channels.size === 0) {
    console.log(`${DIM}No active channels.${RESET}`)
    return
  }

  console.log(`${PRIMARY_BOLD}Active Channels (${channels.size}):${RESET}`)
  for (const [name, info] of channels) {
    if (name.startsWith('presence-')) {
      console.log(`  👥 ${name} (${info.user_count} member(s))`)
    } else if (name.startsWith('private-')) {
      console.log(`  🔒 ${name} (${info.subscription_count} subscriber(s))`)
    } else {
      console.log(`  📡 ${name} (${info.subscription_count} subscriber(s))`)
    }
  }
}

function handlePresence(server: SocketoServer, channel: string | undefined) {
  if (!channel) {
    console.log(`${RED}Usage: /presence <channel_name>${RESET}`)
    return
  }
  if (!channel.startsWith('presence-')) {
    console.log(
      `${RED}'${channel}' is not a presence channel (must start with presence-)${RESET}`,
    )
    return
  }

  const users = server.getPresenceUsers(channel)
  if (!users || users.length === 0) {
    console.log(`${DIM}No active members in '${channel}'.${RESET}`)
    return
  }

  console.log(
    `${PRIMARY_BOLD}Presence Members for '${channel}' (${users.length}):${RESET}`,
  )
  for (const u of users) {
    console.log(`  👤 ${u.id}`)
  }
}

function handleSockets(server: SocketoServer) {
  const sockets = server.getSocketsInfo()
  if (sockets.length === 0) {
    console.log(`${DIM}No active sockets.${RESET}`)
    return
  }

  console.log(`${PRIMARY_BOLD}Active Sockets (${sockets.length}):${RESET}`)
  for (const s of sockets) {
    const userStr = s.userId ? ` [user: ${s.userId}]` : ''
    const chList = s.channels.length > 0 ? s.channels.join(', ') : 'none'
    console.log(`  🔌 ${s.id}${userStr} (Channels: ${chList})`)
  }
}

async function handleTerminate(
  server: SocketoServer,
  userId: string | undefined,
) {
  if (!userId) {
    console.log(`${RED}Usage: /terminate <user_id>${RESET}`)
    return
  }

  try {
    server.terminateUser(userId)
    console.log(
      `${GREEN}✔ Terminated all connections for user '${userId}'${RESET}`,
    )
  } catch (error) {
    console.log(`${RED}Failed to terminate user: ${error}${RESET}`)
  }
}

function handleInfo(server: SocketoServer) {
  const displayHost = urlHost(server.host)
  const uptimeSec = Math.floor((Date.now() - server.getStartTime()) / 1000)
  const hours = Math.floor(uptimeSec / 3600)
  const mins = Math.floor((uptimeSec % 3600) / 60)
  const secs = uptimeSec % 60
  const uptimeStr =
    hours > 0
      ? `${hours}h ${mins}m ${secs}s`
      : mins > 0
        ? `${mins}m ${secs}s`
        : `${secs}s`

  console.log(`
${PRIMARY_BOLD}Server Status:${RESET}
  ${DIM}Host / Port:${RESET}    ws://${displayHost}:${server.port}
  ${DIM}App Key:${RESET}        ${server.appKey}
  ${DIM}App ID:${RESET}         ${server.appId}
  ${DIM}Sockets:${RESET}        ${server.getSocketCount()} active
  ${DIM}Channels:${RESET}       ${server.getChannelsCount()} active
  ${DIM}Users:${RESET}          ${server.getUsersCount()} unique
  ${DIM}Webhook:${RESET}        ${server.webhookUrl || 'disabled'}
  ${DIM}Uptime:${RESET}         ${uptimeStr}
`)
}

function completer(line: string): [Array<string>, string] {
  const trimmed = line.trim()
  const canonicalNames = COMMANDS.map((c) => c.name)

  if (!trimmed.startsWith('/')) {
    return [
      canonicalNames.filter((name) => name.startsWith(`/${trimmed}`)),
      trimmed,
    ]
  }

  const hits = canonicalNames.filter((name) => name.startsWith(trimmed))
  return [hits.length ? hits : canonicalNames, trimmed]
}

function clearGhost() {
  if (process.stdout.isTTY) {
    process.stdout.write('\u001b[s\u001b[K\u001b[u')
  }
}

export function startInteractiveRepl(
  server: SocketoServer,
): readline.Interface {
  let isExecutingCommand = false

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${PRIMARY_BOLD}socketo > ${RESET}`,
    completer,
  })

  type ReadlineInternal = readline.Interface & {
    closed?: boolean
    prevRows?: number
  }

  const renderGhost = () => {
    if (!process.stdout.isTTY) {
      return
    }
    // SAFETY: node readline internal instance exposes current input buffer on the line property.
    const internalRl = rl as ReadlineInternal
    const currentLine = internalRl.line
    if (!currentLine) {
      clearGhost()
      return
    }

    const trimmed = currentLine.trim()
    if (trimmed.startsWith('/')) {
      const match = COMMANDS.find((c) => c.name.startsWith(trimmed))

      if (match?.name.startsWith(trimmed)) {
        const suffix = match.name.slice(trimmed.length)
        if (suffix.length > 0) {
          // Draw ghost suggestion in dim primary color and restore cursor
          process.stdout.write(
            `\u001b[s\u001b[K${DIM}${PRIMARY}${suffix}${RESET}\u001b[u`,
          )
          return
        }
      }
    }
    clearGhost()
  }

  const writeAbovePrompt = (
    writer: (...args: Array<unknown>) => void,
    ...args: Array<unknown>
  ) => {
    // SAFETY: node readline internal instance exposes closed flag and cursor tracking.
    const internalRl = rl as ReadlineInternal
    const isClosed = internalRl.closed
    if (process.stdout.isTTY && !isExecutingCommand && !isClosed) {
      const prevRows = internalRl.prevRows || 0
      if (prevRows > 0) {
        readline.moveCursor(process.stdout, 0, -prevRows)
      }
      readline.cursorTo(process.stdout, 0)
      readline.clearScreenDown(process.stdout)
      writer(...args)
      rl.prompt(true)
      renderGhost()
    } else {
      writer(...args)
    }
  }

  const origLog = console.log
  const origWarn = console.warn
  const origError = console.error

  console.log = (...args: Array<unknown>) => writeAbovePrompt(origLog, ...args)
  console.warn = (...args: Array<unknown>) =>
    writeAbovePrompt(origWarn, ...args)
  console.error = (...args: Array<unknown>) =>
    writeAbovePrompt(origError, ...args)

  const restoreConsole = () => {
    console.log = origLog
    console.warn = origWarn
    console.error = origError
  }

  server.setLogger((...args: Array<unknown>) =>
    writeAbovePrompt(origLog, ...args),
  )

  rl.prompt()

  // Listen to keypress to display clean inline ghost text suggestion
  if (process.stdin.isTTY) {
    readline.emitKeypressEvents(process.stdin)

    process.stdin.on(
      'keypress',
      (_str: string | undefined, key: readline.Key | undefined) => {
        if (key?.name === 'return' || key?.name === 'enter') {
          clearGhost()
          return
        }

        setImmediate(() => {
          renderGhost()
        })
      },
    )
  }

  const runLine = async (line: string) => {
    isExecutingCommand = true
    try {
      // If in interactive TTY, cleanly erase any ghost text on the line above
      if (process.stdout.isTTY) {
        const col = 10 + line.length + 1
        process.stdout.write(`\u001b[1A\u001b[${col}G\u001b[K\u001b[1B\r`)
      }

      const trimmed = line.trim()
      if (!trimmed) {
        return
      }

      const parts = trimmed.startsWith('/')
        ? trimmed.slice(1).split(/\s+/)
        : trimmed.split(/\s+/)
      const cmd = parts[0]?.toLowerCase()
      const args = parts.slice(1)

      switch (cmd) {
        case 'help':
        case 'h':
        case '?':
          printHelp()
          break
        case 'trigger':
        case 't':
        case 'event':
          await handleTrigger(server, args)
          break
        case 'publish':
        case 'pub':
          handlePublish(server, args)
          break
        case 'token':
          handleToken(server, args[0])
          break
        case 'devices':
        case 'd':
          handleDevices(server, args[0])
          break
        case 'channels':
        case 'c':
        case 'list':
          handleChannels(server)
          break
        case 'presence':
        case 'p':
          handlePresence(server, args[0])
          break
        case 'sockets':
        case 's':
          handleSockets(server)
          break
        case 'terminate':
        case 'kick':
          await handleTerminate(server, args[0])
          break
        case 'info':
        case 'status':
        case 'i':
          handleInfo(server)
          break
        case 'verbose':
        case 'v': {
          const isV = server.toggleVerbose()
          console.log(
            `${PRIMARY}ℹ Verbose payload logging is now ${isV ? `${GREEN}enabled${RESET}` : `${YELLOW}disabled${RESET}`}${RESET}`,
          )
          break
        }
        case 'clear':
        case 'cls':
          console.clear()
          server.printBanner()
          break
        case 'quit':
        case 'q':
        case 'exit':
          console.log(`${DIM}Shutting down server...${RESET}`)
          restoreConsole()
          await server.close()
          process.exit(0)
          break
        default:
          console.log(
            `${RED}Unknown command '${trimmed}'. Type /help for available commands.${RESET}`,
          )
          break
      }
    } finally {
      isExecutingCommand = false
      rl.prompt()
    }
  }
  rl.on('line', (line) => {
    void runLine(line)
  })

  const shutDown = async () => {
    restoreConsole()
    await server.close()
    process.exit(0)
  }
  rl.on('close', () => {
    void shutDown()
  })

  return rl
}
