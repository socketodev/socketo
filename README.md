# Socketo

Pusher-compatible, serverless WebSockets for developers. Built on Cloudflare Durable Objects.

## Monorepo Overview

| Package / App               | Path                                                 | Description                                                                                                 |
| --------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **`@socketo/server`**       | [`apps/server/`](./apps/server/)                     | Self-hosted Cloudflare Worker server backed by `ServerDO` and `DatabaseDO` (SQLite)                         |
| **`@socketo/cli`**          | [`packages/cli/`](./packages/cli/)                   | Local standalone Pusher server + CLI tool for development (`npx @socketo/cli start`)                        |
| **`@socketo/core`**         | [`packages/core/`](./packages/core/)                 | Shared Pusher Channels Protocol v7 state machine and authentication core (Node.js, Bun, Cloudflare Workers) |
| **`@socketo/node`**         | [`packages/node/`](./packages/node/)                 | Server SDK for Socketo's push API: user tokens, publish, topics and devices                                 |
| **`@socketo/react-native`** | [`packages/react-native/`](./packages/react-native/) | React Native and Expo SDK: live events and push notifications                                               |

core, cli and server are licensed under GPL-3.0 ([LICENSE](./LICENSE)); the node and react-native SDKs under MIT (their own `LICENSE` files).

## Table of Contents

- [Deployment](#deployment)
- [Stack](#stack)
- [Architecture](#architecture)
- [API Endpoints](#api-endpoints)
- [Channel Types](#channel-types)
- [Usage](#usage)
- [Development](#development)
- [Known Limitations](#known-limitations)

## Deployment

Deploy `@socketo/server` directly from your local terminal to Cloudflare Workers:

### 1. Prerequisites

Install dependencies and sign in to your Cloudflare account with `cf`, the Cloudflare CLI:

```bash
bun install
bunx cf auth login
```

### 2. Set Production Secrets

Configure the `ADMIN_API_TOKEN` secret in Cloudflare for migration authorization:

```bash
cd apps/server && bunx cf workers secrets update ADMIN_API_TOKEN
```

### 3. Deploy to Cloudflare

Build and deploy the Worker:

```bash
bun run --filter=@socketo/server deploy
```

### 4. Initialize Production Database

Run the database migrations against your deployed Worker:

```bash
curl -X POST \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>" \
  https://<your-worker-domain>/migrate
```

Confirm the endpoint returns `{ "success": true, "result": {} }`. Run this migration again whenever a deployment includes new database migrations.

### 5. Add App Record

1. Go to [Durable Objects in Cloudflare Dashboard](https://dash.cloudflare.com/?to=/:account/workers/durable-objects) and select `DatabaseDO`.
2. Open **Data Studio** > Choose `By Name` method > Enter `default` in the input.
3. Select the `apps` table > **Add Row**.

Fill in the row with your key/secret pair:

| Column                 | Value           | Description                                                                                                                                                           |
| ---------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                   | Your app ID     | Unique application identifier                                                                                                                                         |
| `key`                  | Your app key    | Public API key                                                                                                                                                        |
| `secret`               | Your app secret | Private HMAC secret                                                                                                                                                   |
| `max_connections`      | `10000`         | Max concurrent WebSocket connections (`-1` for unlimited)                                                                                                             |
| `enable_client_events` | `1`             | Enable client-to-client events (`1` = enabled, `0` = disabled)                                                                                                        |
| `location_hint`        | Optional        | Initial DO data center placement (full list: [Supported locations](https://developers.cloudflare.com/durable-objects/reference/data-location/#supported-locations-1)) |

> **Note:** `location_hint` controls the initial geographic placement of the `ServerDO` Durable Object instance. If omitted, Cloudflare automatically selects the optimal data center based on the origin of the initial `get()` request.

### 6. Configure Webhooks (Optional)

To receive real-time webhook notifications for channel lifecycle and client events:

1. In Cloudflare Dashboard > **Durable Objects** > `DatabaseDO` > **Data Studio** (`default`).
2. Select the `webhook_endpoints` table > **Add Row**.

| Column       | Value       | Description                                                                                                         |
| ------------ | ----------- | ------------------------------------------------------------------------------------------------------------------- |
| `id`         | Unique ID   | e.g. `wh_1` or a UUID                                                                                               |
| `app_id`     | App ID      | Foreign key matching `apps.id`                                                                                      |
| `url`        | Webhook URL | Destination URL (e.g. `https://api.example.com/pusher/webhook`)                                                     |
| `events`     | JSON Array  | Events to subscribe to: `["channel_occupied", "channel_vacated", "member_added", "member_removed", "client_event"]` |
| `is_enabled` | `1`         | `1` = active, `0` = disabled                                                                                        |

> **Note:** Changes to apps and webhooks via Data Studio take effect within 90 seconds (see Known Limitations).

#### Webhook Request Format

Dispatched as HTTP `POST` with standard Pusher headers:

- `Content-Type: application/json`
- `X-Pusher-Key: <app_key>`
- `X-Pusher-Signature: <hmac_sha256_hex(body, app_secret)>`

Events raised at the same moment, such as those of one closing connection, come together in one request: read the whole `events` array. A request that gets no answer, `429` or `5xx` is sent once more, 1 second later, with the same body.

Payload format:

```json
{
  "time_ms": 1710000000000,
  "events": [
    {
      "name": "channel_occupied",
      "channel": "chat-room"
    }
  ]
}
```

Verify signatures using the official Pusher SDK:

```javascript
const webhook = pusher.webhook({ headers: req.headers, rawBody })
if (webhook.isValid()) {
  const events = webhook.getEvents()
}
```

For local development with `@socketo/cli`:

```bash
npx @socketo/cli start -w http://localhost:3000/api/webhooks --webhook-events channel_occupied,channel_vacated
```

## Stack

- **Runtime:** Cloudflare Workers (Hibernatable WebSockets)
- **State:** Durable Objects with SQLite storage
- **Framework:** Hono + Kysely ORM
- **Protocol:** Pusher Channels Protocol v7 (public, private, and presence channels)

## Architecture

Two Durable Objects power the server:

| DO           | Purpose                                                           |
| ------------ | ----------------------------------------------------------------- |
| `ServerDO`   | WebSocket lifecycle, channel subscriptions, message broadcasting  |
| `DatabaseDO` | App registration and auth (key/secret pairs, persisted in SQLite) |

Each app is identified by a unique key/secret pair. The server verifies HMAC-signed requests for server-to-client broadcasts.

## API Endpoints

All endpoints under `/apps/:key/*` require Pusher REST API authentication (HMAC-SHA256 signature). When using official Pusher server SDKs, authentication is handled automatically.

| Method | Path                                              | Auth Required              | Description                                                                                                                       |
| ------ | ------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/migrate`                                        | `Bearer <ADMIN_API_TOKEN>` | Apply `DatabaseDO` schema migrations                                                                                              |
| `GET`  | `/app/:key`                                       | None                       | WebSocket upgrade (requires `Upgrade: websocket` and `?protocol=7`)                                                               |
| `GET`  | `/apps/:key/sockets`                              | Pusher REST Auth           | Active socket count                                                                                                               |
| `GET`  | `/apps/:key/channels`                             | Pusher REST Auth           | Occupied channel list with optional `info` attributes and `filter_by_prefix` (e.g. `?filter_by_prefix=presence-&info=user_count`) |
| `GET`  | `/apps/:key/channels/:channel_name`               | Pusher REST Auth           | Single channel info (`occupied`, with optional `user_count` or `subscription_count`)                                              |
| `GET`  | `/apps/:key/channels/:channel_name/users`         | Pusher REST Auth           | List of user IDs subscribed to a presence channel                                                                                 |
| `POST` | `/apps/:key/events`                               | Pusher REST Auth           | Trigger a single event                                                                                                            |
| `POST` | `/apps/:key/batch_events`                         | Pusher REST Auth           | Trigger multiple events                                                                                                           |
| `POST` | `/apps/:key/users/:user_id/terminate_connections` | Pusher REST Auth           | Terminate all connections for a specific user                                                                                     |
| `POST` | `/apps/:key/users/:user_id/events`                | Pusher REST Auth           | Deliver event directly to an authenticated user connection (`pusher.user.bind`)                                                   |

### REST API Authentication

Requests to `/apps/:key/*` must include Pusher Channels REST authentication parameters in the query string:

- `auth_key`: Your app key
- `auth_timestamp`: Current Unix timestamp in seconds (must be within ±600 seconds of server time)
- `auth_version`: `1.0`
- `body_md5`: MD5 hex digest of the request body (required for `POST`, `PUT`, `PATCH`)
- `auth_signature`: HMAC-SHA256 signature of `"<METHOD>\n<PATH>\n<SORTED_QUERY_STRING>"` signed with your app secret

## Channel Types

| Type     | Prefix      | Auth Required        | Description                                           |
| -------- | ----------- | -------------------- | ----------------------------------------------------- |
| Public   | _(none)_    | No                   | Anyone can subscribe                                  |
| Private  | `private-`  | Yes (HMAC signature) | Server-authorised subscriptions                       |
| Presence | `presence-` | Yes (HMAC signature) | Private channels with user identity and member events |

### Private Channels

Subscribe with an `auth` signature generated server-side using your app secret:

```
pusher:subscribe → { "channel": "private-orders", "auth": "<APP_KEY>:<signature>" }
```

### Presence Channels

Subscribe with an `auth` signature and `channel_data` containing user identity:

```
pusher:subscribe → {
  "channel": "presence-chat",
  "auth": "<APP_KEY>:<signature>",
  "channel_data": "{\"user_id\":\"123\",\"user_info\":{\"name\":\"Alice\"}}"
}
```

Member lifecycle events are broadcast automatically:

- `pusher_internal:subscription_succeeded` — presence data (`ids`, `hash`, `count`)
- `pusher_internal:member_added` — new member joined
- `pusher_internal:member_removed` — member left

> **Note on Authorization Endpoints:** Socketo acts solely as the realtime WebSocket server and does not host client authorization endpoints (`/pusher/auth` or `/pusher/user-auth`). Your application backend (which holds your `APP_SECRET` and user session) must implement the authorization endpoint or custom handler using the Pusher server SDK (e.g. `pusher.authorizeChannel(...)` for channel authorization or `pusher.authenticateUser(...)` for user authentication).

## Usage

### Client (Pusher JS SDK)

```javascript
import Pusher from 'pusher-js'

const pusher = new Pusher('APP_KEY', {
  wsHost: 'your-worker.workers.dev',
  wssPort: 443,
  forceTLS: true,
  enabledTransports: ['ws'],
  cluster: 'socketo',
  // Required for private/presence channels (hosted on your backend):
  channelAuthorization: {
    endpoint: '/api/pusher/auth',
    headers: {
      Authorization: 'Bearer <USER_SESSION_TOKEN>',
    },
  },
  // Optional: required if using pusher.signin() for user authentication:
  userAuthentication: {
    endpoint: '/api/pusher/user-auth',
  },
})

// Public channel
const publicChannel = pusher
  .subscribe('my-channel')
  .bind('my-event', (message) => {
    console.log(message)
  })

// Private channel (triggers channelAuthorization request to your backend)
const privateChannel = pusher.subscribe('private-chat')

// Presence channel (triggers channelAuthorization request to your backend)
const presenceChannel = pusher.subscribe('presence-chat')
```

### Client events

Client events allow clients to broadcast directly to other subscribers without going through your backend. They are only allowed on **private** or **presence** channels, event names must be prefixed with `client-`, and `enable_client_events` must be set to `1` in your app configuration. Triggering must occur after subscription succeeds:

```js
// Trigger a client event once subscription is established
privateChannel.bind('pusher:subscription_succeeded', () => {
  privateChannel.trigger('client-typing', { user: 'Alice', typing: true })
})

// Listen for client events from other subscribers
privateChannel.bind('client-typing', (data) => {
  console.log(data)
})
```

### Server-to-client broadcast

Trigger events from your backend via Pusher:

```javascript
import Pusher from 'pusher'

const pusher = new Pusher({
  appId: 'APP_ID',
  key: 'APP_KEY',
  secret: 'APP_SECRET',
  host: 'your-worker.workers.dev',
  useTLS: true,
})

// Trigger an event named 'my-event' on a channel called 'my-channel'
await pusher.trigger('my-channel', 'my-event', {
  message: 'Hello from server',
})
```

## Development

```bash
bun install
```

### Setup

1. Configure local environment variables:

   ```bash
   cp apps/server/.dev.vars.example apps/server/.dev.vars
   ```

   Set `ADMIN_API_TOKEN` in `apps/server/.dev.vars` for local migration authorization.

2. Start the server locally:

   ```bash
   bun run dev                          # starts local development server
   bun run --filter=@socketo/server dev # server only
   ```

3. Run database migrations:

   ```bash
   curl -X POST \
     -H "Authorization: Bearer <ADMIN_API_TOKEN>" \
     http://localhost:8787/migrate
   ```

4. Add your app record via [Local Explorer](https://developers.cloudflare.com/workers/development-testing/local-explorer/):
   - Go to [http://localhost:8787/cdn-cgi/local/explorer](http://localhost:8787/cdn-cgi/local/explorer/do/DatabaseDO/default?table=apps)
   - Click **Add Row**
   - Fill and save.

Deploy to Cloudflare Workers:

```bash
bun run --filter=@socketo/server deploy
```

After deployment, configure `ADMIN_API_TOKEN` and run the production migration steps in [Deployment](#deployment) before accessing `DatabaseDO` through Data Studio.

## Known Limitations

- **Config caching:** The Worker caches each app's config (key/secret, `enable_client_events`, `max_connections`, etc.) and webhook endpoints for 60 seconds in Workers KV (`CONFIG_CACHE`, created by `cf deploy`; its edge copy up to 30 seconds more), and passes them to the app's `ServerDO` with every connection and REST call. A change via Data Studio / Local Explorer (a rotated secret, a deleted app, a new webhook) takes effect within 90 seconds for new connections and REST calls, and within about 150 seconds for sockets already connected: the `ServerDO` reads the config again once a minute while they send messages. After a secret rotation the old secret may still be accepted for that long; connected sockets stay connected, and those of a deleted app are closed with `4001`.

- **Unconstrained event size:** Server-side event payloads are not capped to 10 KB by default in the self-hosted edition, allowing larger custom payloads. Large WebSocket messages may still hit Cloudflare platform frame limits. The rest of Pusher's REST limits apply: at most 100 channels per event, valid channel and event names (an event name of at most 200 characters) and a valid `socket_id`, or `400`.

- **Channel Scope:** Only standard **public**, **private** (`private-*`), and **presence** (`presence-*`) channels are supported. Pusher Cache Channels (`cache-*`, `private-cache-*`, `presence-cache-*`) and End-to-End Encrypted Channels (`private-encrypted-*`) are not supported; subscription attempts are rejected with error code `4300`.

- **User Watchlist:** Pusher user watchlist events (`pusher:watchlist`) for tracking online/offline status outside of presence channels are not supported.

- **Subscription counting:** `pusher:subscription_count` events and the `subscription_count` webhook are not sent; `GET /apps/:id/channels/:name?info=subscription_count` returns the count.

- **Connection limits:** as in Pusher's protocol, a connection holds at most 50 channels; a presence channel at most 100 members, with a `user_id` of at most 128 characters and `user_info` of at most 1 KB; client events carry at most 10 KB, 10 a second per connection (past that, error `4301`); a WebSocket frame over 32 KB is refused. A batch holds at most 10 events.
