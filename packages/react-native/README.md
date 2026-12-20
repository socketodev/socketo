# React Native SDK

Receive events and notifications in your app with [Socketo](https://socketo.dev). It works in Expo development builds and in React Native apps with Expo modules, but not in Expo Go.

```sh
npx expo install @socketo/react-native expo-notifications @react-native-async-storage/async-storage @react-native-community/netinfo
```

Create one client when the user logs in, or when the app starts with a user already logged in:

```ts
import { createPushClient } from '@socketo/react-native'

const push = createPushClient({
  appId: 'your-app-id',
  tokenProvider: async () => {
    const response = await fetch('https://api.example.com/push-token')
    return (await response.json()).token
  },
})

push.on('message.created', (event) => {
  addMessage(event.data)
})
```

`tokenProvider` gets a [user token](https://socketo.dev/docs/node#sign-user-tokens) from your backend. The client connects while the app is open, reconnects by itself and hands you each event once.

Do not create it where it can run again, such as in a component's render: each client is another connection, and only `logout()` ends it.

`event` has `data`, `eventId`, `topic` and `push`. Use `push.on('*', handler)` for every event. `on` returns a function that removes the handler, like `push.off(name, handler)`.

## Notifications

[Set up push](https://socketo.dev/docs/push-setup) first, then ask the user:

```ts
const allowed = await push.enablePush()
```

It shows the permission prompt and registers the device. `allowed` is `false` when the user said no.

Call it again at each start and after each login, because the device token can change. This does it without a prompt for users who have not allowed notifications. If your app has its own switch for them, check that too:

```ts
import { getPermissionsAsync } from 'expo-notifications'

if ((await getPermissionsAsync()).granted) {
  await push.enablePush()
}
```

Without `google-services.json`, `enablePush()` throws on Android. Catch the error while you develop without Firebase.

### When to ask

The SDK never asks by itself, so you choose the moment:

| Moment                                 | How                                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| After login                            | Call `enablePush()` after you create the client                                                              |
| At the first start, before login       | Call `requestPermissionsAsync()` from `expo-notifications`. The check above registers the device after login |
| With a button, for example in settings | Call `enablePush()` when the user taps it                                                                    |

After a no, the system may not show the prompt again. Then send the user to the system settings with `Linking.openSettings()` from `react-native`.

### Turn notifications off

For a switch in your settings:

```ts
const off = await push.disablePush()
```

Live events go on. `off` is `false` when it did not work, for example offline: notifications then still arrive, so leave the switch on. Save the user's choice in your app, and call `enablePush()` when they turn it on again.

### Opened notifications and buttons

When the user taps a notification, `onOpen` gets its event, also when the event already came while the app was open, and also for the tap that started the app:

```ts
push.onOpen((event) => navigate('chat', event.data))
```

Opened notifications are reported to your dashboard by themselves. For buttons, see [Action buttons](https://socketo.dev/docs/action-buttons).

## Log out

```ts
const { deviceId } = push
const removed = await push.logout()
```

Do this before you clear your own session. Then send the `deviceId` with your own logout request, so your backend [removes the device](https://socketo.dev/docs/node#log-out) too. `removed` is `false` when the phone could not remove it, for example offline: keep the `deviceId` then and send it later.

`deviceId` is `undefined` when no device is registered, for example when the user has notifications off.

For another user, log out first and then create a new client.

## Channels

Channels share the connection, and are subscribed again after each reconnect:

```ts
const news = push.subscribe('news')
news.bind('headline', ({ data }) => show(data))

const room = push.subscribe('presence-room-9')
room.bind('pusher:member_added', ({ userId }) => refresh(room.members))
room.bind('client-typing', ({ userId }) => showTyping(userId))
room.trigger('client-typing', { on: true })
```

A `private-` or `presence-` channel needs `channelAuthorizer`: it asks your backend, which answers with [`authorizeChannel`](https://socketo.dev/docs/node#channels). `members` maps a presence channel's user ids to their info, and `me` is this user's id. `trigger` sends a client event once subscribed, when the app has client events on. A refused channel gets `pusher:error`. `push.unsubscribe(name)` leaves it.

```ts
channelAuthorizer: async (socketId, channel) => {
  const response = await fetch('https://example.com/socketo/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: session },
    body: JSON.stringify({ socketId, channel }),
  })
  return response.json()
},
```

## Notifications only

Set `realtime: false` to receive notifications without a live connection. Events without `push` then never arrive, and the user does not count as a monthly active user.

Notifications now also arrive while the app is open. To show them, set a [notification handler](https://docs.expo.dev/versions/latest/sdk/notifications/) in `expo-notifications`.

## Options

| Option              | Value                                                                                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `appId`             | From the dashboard                                                                                                                                                                                           |
| `tokenProvider`     | Returns a user token; called again when one expires                                                                                                                                                          |
| `baseUrl`           | Only for the [local server](https://socketo.dev/docs/local-server)                                                                                                                                           |
| `realtime`          | `false` for notifications only                                                                                                                                                                               |
| `channelAuthorizer` | `(socketId, channel)`, returns your backend's `authorizeChannel` answer; for [private and presence channels](#channels)                                                                                      |
| `apnsSandbox`       | Whether iOS tokens are for development; on in development builds                                                                                                                                             |
| `onStateChange`     | Called with `idle`, `connecting`, `ready`, `waiting` (before it tries again) or `stopped` (the server refused the connection; tried again when the app is next opened). At `ready`, load what the app missed |
| `onError`           | Called with `code` and `message`                                                                                                                                                                             |

## Without Expo modules

`CoreClient` is the same client without the native parts. You pass it `platform` and `storage`, and call `setAppState`, `networkChanged`, `handlePushData`, `registerDevice`, `reportOpened` and `logout` yourself.

## License

MIT
