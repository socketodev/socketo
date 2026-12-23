# @socketo/cli

Local [Socketo](https://socketo.dev) server for development, without an account. One port serves the Pusher Channels protocol, for Pusher's own libraries, and Socketo's push API, for Socketo's SDKs.

It needs [Node.js](https://nodejs.org/) 22 or later:

```bash
npx @socketo/cli@latest start
```

It listens on `localhost:8787` with one app:

| App ID      | App key     | App secret     |
| ----------- | ----------- | -------------- |
| `app_local` | `app_local` | `sk_local_dev` |

To reach it from a phone, start it with `--host 0.0.0.0` and use your computer's address.

## Push API

With [`@socketo/node`](https://www.npmjs.com/package/@socketo/node) in your backend:

```ts
import { PushClient } from '@socketo/node'

const push = new PushClient({
  appId: 'app_local',
  appSecret: 'sk_local_dev',
  baseUrl: 'http://localhost:8787',
})

await push.publish({
  to: { userId: 'u_123' },
  event: 'message.created',
  data: { text: 'hi' },
  push: { title: 'New message', body: 'hi' },
})
```

[`@socketo/react-native`](https://www.npmjs.com/package/@socketo/react-native) takes the same `appId` and `baseUrl`. The HTTP API is under `/v1/apps/app_local`, the WebSocket at `/v1/apps/app_local/ws`.

A connected user gets the event live, also one signed in with `pusher:signin` through Pusher's libraries. For the devices of a user who is not connected, the notification is printed and kept in memory, never sent; `GET /local/pushes?eventId=` returns it. More in [Local server](https://socketo.dev/docs/local-server).

## Usage

```
npx @socketo/cli@latest [command] [options]

Commands:
  start [options]              Start the server (default when no command given)
  subscribe <channel>          Subscribe to a channel and watch live events
  trigger <ch> <event> [data]  Trigger an event on a channel via REST
  info                         Show server status and active channels
  sockets                      Show active WebSocket connections count
  presence <channel>           Show active users in a presence channel
  terminate <user_id>          Terminate all connections for a user
  generate                     Generate client/server code with prefilled keys
  help                         Show this help message

Options:
  -p, --port <port>            Port (default: 8787)
  -H, --host <host>            Host address to bind (default: localhost)
  -i, --app-id <id>            App ID (default: app_local)
  -k, --app-key <key>          Pusher App Key (default: the app ID)
  -s, --app-secret <secret>    App Secret (default: sk_local_dev)
  -w, --webhook <url>          Outbound webhook target URL
  --webhook-url <url>          Same as --webhook
  --webhook-events <events>    Comma-separated webhook event types
  -v, --verbose                Log detailed event payloads and socket activity
  --disable-client-events      Disable client-triggered events (client-*)
  --socket-id <id>             Exclude socket from broadcast (trigger)
  --user-id <id>               User ID for presence channels (subscribe)
  -h, --help                   Show this help message
```

### Environment Variables

You can also configure default credentials and webhooks via environment variables:

| Variable                 | Description                             | Default        |
| ------------------------ | --------------------------------------- | -------------- |
| `SOCKETO_APP_ID`         | App ID                                  | `app_local`    |
| `SOCKETO_APP_KEY`        | Pusher App Key                          | The app ID     |
| `SOCKETO_APP_SECRET`     | App Secret                              | `sk_local_dev` |
| `SOCKETO_WEBHOOK_URL`    | Webhook URL for outbound event delivery | _(none)_       |
| `SOCKETO_WEBHOOK_EVENTS` | Comma-separated event types to dispatch | All events     |

### Webhooks

With `--webhook <url>`, the server sends Pusher's webhooks: `channel_occupied`, `channel_vacated`, `member_added`, `member_removed` and `client_event`, or only those in `--webhook-events`. They have Pusher's format and signature, so `pusher.webhook()` of Pusher's server library verifies them. One request can hold several events. A request that gets no answer within 5 seconds, `429` or `5xx` is sent once more, a second later. Failures are logged only with `--verbose`.

## Pusher's libraries

### Client

```ts
import Pusher from 'pusher-js'

const pusher = new Pusher('app_local', {
  wsHost: 'localhost',
  wsPort: 8787,
  forceTLS: false,
  enabledTransports: ['ws'],
  cluster: 'local',
})
```

### Server

```ts
import Pusher from 'pusher'

const server = new Pusher({
  appId: 'app_local',
  key: 'app_local',
  secret: 'sk_local_dev',
  host: 'localhost:8787',
  useTLS: false,
})

server.trigger('my-channel', 'my-event', { hello: 'world' })
```

## Interactive Console (Live REPL)

When the server is running in an interactive terminal, you can type slash commands directly into the server window without needing a second terminal or `curl`:

```
socketo > /help

Interactive Commands (Type / to filter, Tab to complete):
  /trigger <channel> <event> [data]  (alias: /t, /event)
    Trigger an event to a channel (JSON or raw string)

  /publish <user_id|#topic> <event> [json_data]  (alias: /pub)
    Publish with the push API: live to a connected user, else printed as a push to the user's devices

  /token <user_id>
    Sign a user token (one hour) for /v1/apps/{appId}/ws

  /devices <user_id>                 (alias: /d)
    List a user's registered devices

  /channels                          (alias: /c, /list)
    List all active channels with subscriber counts

  /presence <channel>                (alias: /p)
    Show active users in a presence channel

  /sockets                           (alias: /s)
    Show active WebSocket connections and their channels

  /terminate <user_id>               (alias: /kick)
    Terminate all connections for a user

  /info                              (alias: /status, /i)
    Show server status, active connections, and uptime

  /verbose                           (alias: /v)
    Toggle live verbose payload logging on / off

  /clear                             (alias: /cls)
    Clear the terminal screen

  /help                              (alias: /h, /?)
    Show available interactive commands

  /quit                              (alias: /q)
    Stop server and exit
```

## CLI Commands

The commands below talk to a running server. If it was started with another port, host, key or secret, pass them the same options. `socketo` is the command after `npm install -g @socketo/cli`; without it, write `npx @socketo/cli@latest`.

### `socketo subscribe <channel>`

Subscribe to a channel and watch events in real-time:

```bash
socketo subscribe my-channel
socketo subscribe presence-chat --user-id alice
```

### `socketo trigger <channel> <event> [data]`

Trigger events from the terminal:

```bash
socketo trigger my-channel my-event '{"hello":"world"}'
```

### `socketo info`

Show server status and active channels:

```bash
socketo info
```

### `socketo sockets`

Show active WebSocket connection count:

```bash
socketo sockets
```

### `socketo presence <channel>`

Show active members in a presence channel:

```bash
socketo presence presence-chat
```

### `socketo terminate <user_id>`

Terminate all active connections for a user:

```bash
socketo terminate user-1
```

### `socketo generate`

Generate client/server boilerplate code with prefilled keys:

```bash
socketo generate
```

## Supported

**Channels**

- Public channels (`<name>`)
- Private channels (`private-<name>`) with HMAC SHA-256 signature verification
- Presence channels (`presence-<name>`) with `user_id` and `user_info` lifecycle

**WebSocket Protocol**

- `pusher:connection_established` handshake (with `socket_id` and `activity_timeout: 120`)
- Subscribe / unsubscribe (public, private, presence)
- Client events (`client-*`)
- Ping / pong with activity timeout
- User signin (`pusher:signin` / `pusher:signin_success`)
- Auth signature validation (always; the secret defaults to `sk_local_dev`)

**Presence Channels**

- `channel_data` with `user_id` and `user_info`
- `pusher_internal:subscription_succeeded` with member list (`ids`, `hash`, `count`)
- `member_added` / `member_removed` events (with `user_id` in client events)

**REST API**

| Method | Path                                             | Description                                 |
| ------ | ------------------------------------------------ | ------------------------------------------- |
| `GET`  | `/apps/:id/sockets`                              | Active socket count                         |
| `POST` | `/apps/:id/events`                               | Trigger events (single or multi-channel)    |
| `POST` | `/apps/:id/batch_events`                         | Batch trigger (max 10 events)               |
| `POST` | `/apps/:id/auth`                                 | Auth endpoint for private/presence channels |
| `GET`  | `/apps/:id/channels`                             | List channels                               |
| `GET`  | `/apps/:id/channels/:name`                       | Channel info                                |
| `GET`  | `/apps/:id/channels/:name/users`                 | Presence users                              |
| `POST` | `/apps/:id/users/:user_id/terminate_connections` | Disconnect user                             |
| `POST` | `/apps/:id/users/:user_id/events`                | Send event directly to authenticated user   |

Query params: `?filter_by_prefix=` and `?info=user_count,subscription_count`.

As with Pusher, an event goes to at most 100 channels and carries at most 10 KB of data; past either, the trigger is refused with `400`.

**Limits**

- A connection: 50 channels, 32 KB a message, and 10 client events a second of 10 KB each.
- A presence channel: 100 members, each with a `user_id` of 128 characters and a `user_info` of 1 KB.

**State**

Everything is kept in memory and gone when you stop the server.

**CORS**

The Pusher REST API (`/apps/*`) returns `Access-Control-Allow-Origin: *`. The push API under `/v1` does not: call it from your backend or a native app.

## Not Supported

- Encrypted channels (`private-encrypted-*`)
- Cache channels (`cache-*`, `private-cache-*`, `presence-cache-*`)
- Watchlist events
- TLS / WSS termination (local plain HTTP/WS development only)
