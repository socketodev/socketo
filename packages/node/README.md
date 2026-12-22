# Node SDK

Publish events and sign user tokens from your backend with [Socketo](https://socketo.dev). It has no dependencies and runs on Node 20+, Bun, Deno and Cloudflare Workers.

```sh
npm install @socketo/node
```

```ts
import { PushClient } from '@socketo/node'

const push = new PushClient({
  appId: process.env.PUSH_APP_ID!,
  appSecret: process.env.PUSH_APP_SECRET!,
})

const { data, error } = await push.publish({
  to: { userId: 'u_123' },
  event: 'message.created',
  data: { chatId: 'c_9', text: 'hi' },
  push: { title: 'New message', body: 'hi' },
})
```

Keep the app secret on your server. For the [local server](https://socketo.dev/docs/local-server), add `baseUrl: 'http://localhost:8787'`. A missing `appId` or `appSecret` throws here, so an unset variable shows at startup.

A request gives up after 10 seconds with `network`; set `timeout` in milliseconds for another limit.

## Errors

Methods that call the API do not throw: check `error` first.

```ts
if (error) {
  console.error(error.status, error.code, error.message)
}
```

| `error`      | Value                                                                                                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`     | The HTTP status, or `0` when there was no answer                                                                                                                                       |
| `code`       | A code from the [HTTP API](https://socketo.dev/docs/http-api#errors), `network`, `invalid_argument`, or `invalid_response` (an answer that is not the API's, from a proxy for example) |
| `errors`     | Every mistake in the request, with its `path`                                                                                                                                          |
| `retryAfter` | Seconds to wait, with `rate_limited`                                                                                                                                                   |

The SDK does not retry by itself.

## Sign user tokens

Your app asks your backend for a token. Sign one for the user who is logged in:

```ts
app.get('/push-token', requireLogin, async (req, res) => {
  const { data: token, error } = await push.createUserToken(req.user.id)
  if (error) return res.status(500).end()
  res.json({ token })
})
```

It is valid for an hour. Pass `{ expiresIn }` in seconds for another time, up to 24 hours.

A web app on `pusher-js` signs its user in with Pusher's user authentication instead. Answer its endpoint with `authenticateUser`:

```ts
app.post('/pusher/user-auth', requireLogin, async (req, res) => {
  res.json(await push.authenticateUser(req.body.socket_id, { id: req.user.id }))
})
```

## Publish

`to` is a user or a topic: `{ userId: 'u_123' }` or `{ topic: 'streamer-42' }`. Leave out `push` for events that only matter while the app is open. An event is at most 4 KB: for long content, send an id and let the app load the rest. All fields are in the [HTTP API](https://socketo.dev/docs/http-api#publish-an-event).

Pass an array to publish up to 100 events in one request:

```ts
const { data, error } = await push.publish([event1, event2])
// data.eventIds, in the same order
```

When you retry, set your own `eventId` on the event, so the app can drop the second copy. Retry `network`, not `invalid_response`: that request reached the server.

A user with the app open gets the event live and no notification. Set `push.always: true` for a notification on every device anyway, for reminders and security alerts.

## Channels

`to: { channel: 'news' }` publishes to a channel's subscribers, live only: no `push`.

Your app subscribes to a `private-` or `presence-` channel with an answer from your backend. Add an endpoint that checks your own session, then returns:

```ts
// private-
return push.authorizeChannel(socketId, channel)
// presence-: the member others see
return push.authorizeChannel(socketId, channel, {
  user_id: userId,
  user_info: { name },
})
```

Sign only channels this user may join. `authorizeChannel` and `authenticateUser` throw a `TypeError` when the socket id or the channel name, which come from the client, is malformed: answer `403` then.

## Topics

```ts
await push.subscribe('streamer-42', 'u_123')
await push.unsubscribe('streamer-42', 'u_123')
```

## Log out

Call this from your logout endpoint, with the `deviceId` your app sent:

```ts
if (deviceId) {
  await push.removeDevice(userId, deviceId)
}
```

The app has no `deviceId` when the user has notifications off. For "log out everywhere", call `removeAllDevices(userId)`.

## Import devices

When you move from another push service, bring the push tokens you already have. Pass one device, or an array of up to 100:

```ts
const { data, error } = await push.importDevices([
  { userId: 'u_1', platform: 'android', token: fcmToken, provider: 'fcm' },
  { userId: 'u_2', platform: 'ios', token: apnsToken, provider: 'apns' },
])
// data.deviceIds, in the same order; null for a device that was not imported
```

[Import devices](https://socketo.dev/docs/http-api#import-devices) says when a device is not imported, and which tokens work.

## License

MIT
