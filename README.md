# Socketo

Pusher-compatible WebSocket server on Cloudflare Workers and Durable Objects. It speaks the Pusher Channels protocol 7, so Pusher's own client and server libraries work with it: change the host.

## Packages

| Package                                             | Description                                                                       | License |
| --------------------------------------------------- | --------------------------------------------------------------------------------- | ------- |
| [`@socketo/server`](./apps/server/)                 | The self-hosted server, described below                                           | GPL-3.0 |
| [`@socketo/cli`](./packages/cli/)                   | Local server for development: `npx @socketo/cli start`                            | GPL-3.0 |
| [`@socketo/core`](./packages/core/)                 | The protocol's state machine and authentication, shared by the server and the CLI | GPL-3.0 |
| [`@socketo/node`](./packages/node/)                 | Server SDK for Socketo's push API, which the self-hosted server does not have     | MIT     |
| [`@socketo/react-native`](./packages/react-native/) | React Native and Expo SDK for the same push API                                   | MIT     |

## Deployment

You need [Bun](https://bun.sh) and a Cloudflare account.

### 1. Install and sign in

```bash
bun install
bunx cf auth login
```

### 2. Set the admin token

`ADMIN_API_TOKEN` protects `POST /migrate`. Choose a long random value:

```bash
cd apps/server && bunx cf workers secrets update ADMIN_API_TOKEN
```

### 3. Deploy

From the repository's root:

```bash
bun run --filter=@socketo/server deploy
```

### 4. Create the database

```bash
curl -X POST \
  -H "Authorization: Bearer <ADMIN_API_TOKEN>" \
  https://<your-worker-domain>/migrate
```

It returns `{ "success": true, "result": {} }`. You need this once: later migrations run by themselves when the database starts.

### 5. Add an app

In the Cloudflare dashboard, open [Durable Objects](https://dash.cloudflare.com/?to=/:account/workers/durable-objects) > `DatabaseDO` > **Data Studio**, choose `By Name` and enter `default`. Add a row to the `apps` table:

| Column                 | Value                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                   | Your app ID                                                                                                                                                                                |
| `key`                  | Your app key, public                                                                                                                                                                       |
| `secret`               | Your app secret: a long random value, only for your backend                                                                                                                                |
| `max_connections`      | Concurrent connections, `10000` by default; `-1` for no limit                                                                                                                              |
| `enable_client_events` | `1` (default) lets clients send `client-` events, `0` does not                                                                                                                             |
| `location_hint`        | Optional: [where to create](https://developers.cloudflare.com/durable-objects/reference/data-location/#supported-locations-1) the app's Durable Object; by default, near its first request |

### 6. Add a webhook (optional)

Add a row to the `webhook_endpoints` table in the same place:

| Column       | Value                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | Any unique ID                                                                                                                   |
| `app_id`     | The app's `id`                                                                                                                  |
| `url`        | Where to send the events                                                                                                        |
| `events`     | A JSON array of the events to send: `["channel_occupied", "channel_vacated", "member_added", "member_removed", "client_event"]` |
| `is_enabled` | `1` (default) or `0`                                                                                                            |

Webhooks have Pusher's format and signature, so `pusher.webhook()` of Pusher's server library verifies them. One request can hold several events: read the whole `events` array. A request that gets no answer within 5 seconds, `429` or `5xx` is sent once more, a second later, with the same body.

## Usage

### Client

With [pusher-js](https://github.com/pusher/pusher-js):

```javascript
import Pusher from 'pusher-js'

const pusher = new Pusher('APP_KEY', {
  wsHost: '<your-worker-domain>',
  wssPort: 443,
  forceTLS: true,
  enabledTransports: ['ws'],
  cluster: 'socketo', // required by pusher-js, not used
  // For private and presence channels: an endpoint of your backend
  channelAuthorization: { endpoint: '/api/pusher/auth' },
})

pusher.subscribe('my-channel').bind('my-event', (data) => {
  console.log(data)
})
```

The server does not host the authorization endpoints. Your backend does, with `pusher.authorizeChannel()` for private and presence channels and `pusher.authenticateUser()` for `pusher.signin()`.

### Server

With [pusher](https://github.com/pusher/pusher-http-node):

```javascript
import Pusher from 'pusher'

const pusher = new Pusher({
  appId: 'APP_ID',
  key: 'APP_KEY',
  secret: 'APP_SECRET',
  host: '<your-worker-domain>',
  useTLS: true,
})

await pusher.trigger('my-channel', 'my-event', { message: 'Hello' })
```

## Endpoints

Requests under `/apps` need [Pusher's request signature](https://pusher.com/docs/channels/library_auth_reference/rest-api/#authentication), which Pusher's server libraries add.

| Method | Path                                             | Description                                                                         |
| ------ | ------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `GET`  | `/app/:key`                                      | WebSocket connection, with `?protocol=7`                                            |
| `POST` | `/apps/:id/events`                               | Send an event                                                                       |
| `POST` | `/apps/:id/batch_events`                         | Send up to 10 events                                                                |
| `GET`  | `/apps/:id/channels`                             | Occupied channels; `filter_by_prefix`, `info=user_count,subscription_count`         |
| `GET`  | `/apps/:id/channels/:name`                       | One channel; `info=user_count` (presence) or `info=subscription_count` (the others) |
| `GET`  | `/apps/:id/channels/:name/users`                 | User IDs in a presence channel                                                      |
| `GET`  | `/apps/:id/sockets`                              | Number of connections                                                               |
| `POST` | `/apps/:id/users/:user_id/events`                | Send an event to a signed-in user                                                   |
| `POST` | `/apps/:id/users/:user_id/terminate_connections` | Close a user's connections                                                          |
| `POST` | `/migrate`                                       | Create the database, with `Authorization: Bearer <ADMIN_API_TOKEN>`                 |

## Architecture

- **`ServerDO`**, one Durable Object per app: its connections, channels, presence and broadcasts. It hibernates while its sockets are idle.
- **`DatabaseDO`**, a single one: apps and webhook endpoints, in SQLite.

The Worker caches each app's row and webhooks in Workers KV. A change in `DatabaseDO`, such as a new secret or webhook, reaches new connections and REST calls within 90 seconds, and open connections that send messages within about 150. Until then the old secret may still work. Deleting an app closes its open connections with `4001`.

## Differences from Pusher

- **Not supported:** cache channels (`cache-`, `private-cache-`, `presence-cache-`) and encrypted channels (`private-encrypted-`), refused with error `4300`; watchlist events; the `pusher:subscription_count` event and the `subscription_count` webhook.
- **Event size:** events sent from your backend are not limited to 10 KB. Cloudflare's own limits still apply.

Pusher's other limits apply:

- **Per connection:** 50 channels, 32 KB a message, and 10 client events a second of 10 KB each.
- **Per presence channel:** 100 members, each with a `user_id` of 128 characters and a `user_info` of 1 KB.
- **Per event:** 100 channels and a name of 200 characters.

## Development

```bash
bun install
cp apps/server/.dev.vars.example apps/server/.dev.vars   # set ADMIN_API_TOKEN
bun run dev                                              # http://localhost:8787
```

Create the database as in [step 4](#4-create-the-database), on `http://localhost:8787/migrate`. Then add an app in the [Local Explorer](http://localhost:8787/cdn-cgi/local/explorer/do/DatabaseDO/default?table=apps).
