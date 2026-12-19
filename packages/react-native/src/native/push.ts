// React Native layer over the core (start.md): app state, network, native push tokens,
// categories, taps and action buttons through expo-notifications. No Firebase SDK.
import AsyncStorage from '@react-native-async-storage/async-storage'
import NetInfo from '@react-native-community/netinfo'
import type { Notification, NotificationResponse } from 'expo-notifications'
import {
  addNotificationReceivedListener,
  addNotificationResponseReceivedListener,
  addPushTokenListener,
  clearLastNotificationResponseAsync,
  DEFAULT_ACTION_IDENTIFIER,
  dismissNotificationAsync,
  getDevicePushTokenAsync,
  getLastNotificationResponseAsync,
  requestPermissionsAsync,
  setNotificationCategoryAsync,
  unregisterForNotificationsAsync,
} from 'expo-notifications'
import { AppState, Platform } from 'react-native'

import type { ChannelAuthorizer } from '../core/channels.ts'
import type { ClientError, ConnectionState, PushEvent } from '../core/client.ts'
import { CoreClient } from '../core/client.ts'

export interface CategoryAction {
  readonly id: string
  readonly title: string
  // A text field (e.g. "Reply"); the text arrives as ActionEvent.input.
  readonly input?: {
    readonly placeholder?: string
    readonly submitTitle?: string
  }
  // Brings the app to the foreground; otherwise the action runs in the background.
  readonly opensApp?: boolean
}

export interface Category {
  readonly id: string
  readonly actions: ReadonlyArray<CategoryAction>
}

export interface ActionEvent {
  readonly actionId: string
  readonly event: PushEvent | undefined
  readonly input: string | undefined
}

export interface PushClientOptions {
  readonly appId: string
  readonly tokenProvider: () => Promise<string>
  readonly baseUrl?: string
  // APNs environment of this build; defaults to __DEV__ (development builds use the sandbox).
  readonly apnsSandbox?: boolean
  // false: push-only, no socket (how-it-works.md → Notifications only).
  readonly realtime?: boolean
  // Asks your backend to authorize a private or presence channel (subscribe).
  readonly channelAuthorizer?: ChannelAuthorizer
  readonly onStateChange?: (state: ConnectionState) => void
  readonly onError?: (error: ClientError) => void
}

type Handler = (event: PushEvent) => void
type ActionHandler = (action: ActionEvent) => void

interface Subscription {
  remove(): void
}

const platform = Platform.OS === 'ios' ? 'ios' : 'android'

function stringValue(value: unknown) {
  return typeof value === 'string' ? value : undefined
}

// The push's data (start.md → What a push contains): Android FCM data, or the top-level keys of an iOS push. A local
// notification the app scheduled itself carries it in content.data.
function pushData(notification: Notification) {
  const { content, trigger } = notification.request
  const isPush =
    trigger !== null && 'type' in trigger && trigger.type === 'push'
  const raw = isPush
    ? (trigger.remoteMessage?.data ?? trigger.payload ?? {})
    : (content.data ?? {})
  return {
    eventId: stringValue(raw.eventId),
    event: stringValue(raw.event),
    topic: stringValue(raw.topic),
    payload: stringValue(raw.payload),
    title: content.title ?? undefined,
    body: content.body ?? undefined,
  }
}

// Create after login: connects on its own while the app is in the foreground.
export function createPushClient(options: PushClientOptions) {
  const client = new CoreClient({
    appId: options.appId,
    platform,
    tokenProvider: options.tokenProvider,
    storage: AsyncStorage,
    baseUrl: options.baseUrl,
    realtime: options.realtime,
    channelAuthorizer: options.channelAuthorizer,
    onStateChange: options.onStateChange,
    onError: options.onError,
  })
  const actionHandlers = new Set<ActionHandler>()
  const subscriptions: Array<Subscription> = []
  let tokenListener: Subscription | undefined
  let network: string | undefined

  const handleResponse = async (response: NotificationResponse) => {
    const data = pushData(response.notification)
    if (data.eventId === undefined) {
      return
    }
    void client.reportOpened(data.eventId)
    const event = await client.handlePushData(data)
    if (response.actionIdentifier === DEFAULT_ACTION_IDENTIFIER) {
      return
    }
    // iOS removes a notification when a button is tapped; Android leaves it to the app. After a
    // reply, Android 15+ keeps it anyway, with its buttons and the sent text.
    void dismissNotificationAsync(response.notification.request.identifier)
    for (const handler of actionHandlers) {
      handler({
        actionId: response.actionIdentifier,
        event,
        input: response.userText,
      })
    }
  }

  const register = async (token: string) => {
    await client.registerDevice(
      platform === 'ios'
        ? { token, provider: 'apns', sandbox: options.apnsSandbox ?? __DEV__ }
        : { token, provider: 'fcm' },
    )
  }

  // Follows app state and the network from the start; the core connects on its own.
  subscriptions.push(
    AppState.addEventListener('change', (state) => {
      if (state === 'active' || state === 'background') {
        void client.setAppState(state)
      }
    }),
    // A changed network (Wi-Fi ↔ cellular, offline → online) reconnects at once.
    {
      remove: NetInfo.addEventListener((state) => {
        const current = `${state.type}:${String(state.isConnected)}`
        if (network !== undefined && network !== current) {
          client.networkChanged(state.isConnected !== false)
        }
        network = current
      }),
    },
    // A push that arrived while the app was open but the socket was not (yet) ready.
    addNotificationReceivedListener((notification) => {
      void client.handlePushData(pushData(notification))
    }),
    addNotificationResponseReceivedListener((response) => {
      void handleResponse(response)
    }),
  )
  // A tap that cold-started the app; resolves after the caller registered its handlers.
  void getLastNotificationResponseAsync().then(async (last) => {
    if (last !== null) {
      await clearLastNotificationResponseAsync()
      await handleResponse(last)
    }
  })

  return {
    client,

    // Known after enablePush registered the device; send it with your logout request.
    get deviceId() {
      return client.deviceId
    },

    on(event: string, handler: Handler) {
      client.on(event, handler)
    },

    off(event: string, handler: Handler) {
      client.off(event, handler)
    },

    // A channel on the same socket: bind its events, trigger client events, read presence members.
    subscribe(channel: string) {
      return client.subscribe(channel)
    },

    unsubscribe(channel: string) {
      client.unsubscribe(channel)
    },

    // Asks for permission and registers the native push token (APNs on iOS, FCM on Android);
    // re-registers when the token changes. Resolves to whether pushes are allowed.
    async enablePush() {
      const permission = await requestPermissionsAsync()
      if (!permission.granted) {
        return false
      }
      const token: unknown = (await getDevicePushTokenAsync()).data
      if (typeof token === 'string') {
        await register(token)
      }
      // One listener, however often the app calls this.
      tokenListener?.remove()
      tokenListener = addPushTokenListener((token) => {
        if (typeof token.data === 'string') {
          void register(token.data)
        }
      })
      return true
    },

    // The user turned notifications off in your app; live events go on. Resolves to whether it
    // worked: false when offline, and then pushes still arrive. enablePush turns them on again.
    async disablePush() {
      const removed = await client.unregisterDevice()
      if (removed) {
        tokenListener?.remove()
        tokenListener = undefined
      }
      return removed
    },

    // Action buttons per category (action-buttons.md); publish with push.category = id.
    async setCategories(categories: ReadonlyArray<Category>) {
      await Promise.all(
        categories.map((category) =>
          setNotificationCategoryAsync(
            category.id,
            category.actions.map((action) => ({
              identifier: action.id,
              buttonTitle: action.title,
              textInput:
                action.input === undefined
                  ? undefined
                  : {
                      placeholder: action.input.placeholder ?? '',
                      submitButtonTitle:
                        action.input.submitTitle ?? action.title,
                    },
              options: { opensAppToForeground: action.opensApp ?? false },
            })),
          ),
        ),
      )
    },

    // Runs when the user taps an action button; call your own backend from here.
    onAction(handler: ActionHandler) {
      actionHandlers.add(handler)
      return () => actionHandlers.delete(handler)
    },

    // Call on logout: the device stops getting this user's pushes and the socket closes for good.
    // Create a new instance for the next user.
    async logout() {
      for (const subscription of subscriptions.splice(0)) {
        subscription.remove()
      }
      tokenListener?.remove()
      tokenListener = undefined
      await client.logout()
      if (platform === 'android') {
        // Deletes the FCM token, so the next user gets a new one (start.md → Log out). It fails
        // offline and without Firebase; the user is logged out either way.
        try {
          await unregisterForNotificationsAsync()
        } catch (error) {
          options.onError?.({
            code: 'push_token',
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
    },
  }
}

export type PushClient = ReturnType<typeof createPushClient>
