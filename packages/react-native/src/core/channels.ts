// Channels on the same socket as the user's events (start.md → Channels): Pusher's protocol 7
// subscriptions, private and presence channels authorized by your backend, presence members and
// client events. CoreClient owns the socket; a Channel keeps its handlers and members across
// reconnects, and CoreClient subscribes it again on each new connection.

import type { Json, JsonObject } from './json.ts'
import { isRecord, parseJson, stringField } from './json.ts'

export interface ChannelEvent {
  readonly event: string
  readonly channel: string
  // The event's data, parsed when it is JSON text. For an event your backend published with
  // /publish, the published data, with its eventId.
  readonly data: Json
  readonly eventId?: string
  // The sender of a client event on a presence channel.
  readonly userId?: string
}

export type ChannelHandler = (event: ChannelEvent) => void

// What your backend's authorization endpoint answers (Node SDK: authorizeChannel).
export interface ChannelAuth {
  readonly auth: string
  readonly channel_data?: string
}

export type ChannelAuthorizer = (
  socketId: string,
  channel: string,
) => Promise<ChannelAuth>

export function parseChannelAuth(value: unknown): ChannelAuth | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('auth' in value) ||
    typeof value.auth !== 'string'
  ) {
    return undefined
  }
  if (!('channel_data' in value) || value.channel_data === undefined) {
    return { auth: value.auth }
  }
  return typeof value.channel_data === 'string'
    ? { auth: value.auth, channel_data: value.channel_data }
    : undefined
}

export function needsAuth(name: string) {
  return name.startsWith('private-') || name.startsWith('presence-')
}

// A publish's envelope (start.md → Events): eventId, topic, data, push, ts.
function unwrap(data: Json): Pick<ChannelEvent, 'data' | 'eventId'> {
  if (
    isRecord(data) &&
    typeof data.eventId === 'string' &&
    isRecord(data.data) &&
    typeof data.ts === 'number'
  ) {
    return { data: data.data, eventId: data.eventId }
  }
  return { data }
}

export class Channel {
  readonly name: string
  // Presence channels: the members by user id, with their user info.
  readonly members = new Map<string, Json>()
  // Presence channels: this user's id, from the authorization's channel_data.
  me: string | undefined
  #subscribed = false
  // A subscribe sent on the current connection, confirmed or not: unsubscribe must undo it.
  #requested = false
  readonly #handlers = new Map<string, Set<ChannelHandler>>()
  readonly #send: (message: JsonObject) => boolean

  constructor(name: string, send: (message: JsonObject) => boolean) {
    this.name = name
    this.#send = send
  }

  get subscribed() {
    return this.#subscribed
  }

  get requested() {
    return this.#requested
  }

  // From CoreClient: it sent this channel's subscribe.
  sent(me?: string) {
    this.#requested = true
    this.me = me
  }

  // `*` gets every event. System events: pusher:subscription_succeeded, pusher:member_added,
  // pusher:member_removed, pusher:error.
  bind(event: string, handler: ChannelHandler) {
    const handlers = this.#handlers.get(event) ?? new Set()
    handlers.add(handler)
    this.#handlers.set(event, handlers)
    return this
  }

  unbind(event: string, handler: ChannelHandler) {
    this.#handlers.get(event)?.delete(handler)
    return this
  }

  // A client event to the channel's other subscribers: a `client-` name, on a private or presence
  // channel, once subscribed. False when it was not sent.
  trigger(event: string, data: Json) {
    if (
      !event.startsWith('client-') ||
      !needsAuth(this.name) ||
      !this.#subscribed
    ) {
      return false
    }
    return this.#send({ event, channel: this.name, data })
  }

  // From CoreClient: a message on this channel.
  receive(message: JsonObject) {
    const event = stringField(message, 'event') ?? ''
    const raw = message.data
    const data =
      typeof raw === 'string' ? (parseJson(raw) ?? raw) : (raw ?? null)
    switch (event) {
      case 'pusher_internal:subscription_succeeded': {
        this.#subscribed = true
        this.members.clear()
        const presence = isRecord(data) ? data.presence : undefined
        const hash = isRecord(presence) ? presence.hash : undefined
        if (isRecord(hash)) {
          for (const [id, info] of Object.entries(hash)) {
            this.members.set(id, info)
          }
        }
        this.#emit({
          event: 'pusher:subscription_succeeded',
          channel: this.name,
          data,
        })
        return
      }
      case 'pusher_internal:member_added':
      case 'pusher_internal:member_removed': {
        const userId = isRecord(data) ? stringField(data, 'user_id') : undefined
        if (userId === undefined) {
          return
        }
        const added = event === 'pusher_internal:member_added'
        if (added && isRecord(data)) {
          this.members.set(userId, data.user_info ?? null)
        } else {
          this.members.delete(userId)
        }
        this.#emit({
          event: added ? 'pusher:member_added' : 'pusher:member_removed',
          channel: this.name,
          data,
          userId,
        })
        return
      }
    }
    // Protocol events this client does not use (Pusher's subscription_count, for one).
    if (event.startsWith('pusher_internal:')) {
      return
    }
    const userId = stringField(message, 'user_id')
    this.#emit({
      event,
      channel: this.name,
      // A client event's data is the sender's own, never our envelope.
      ...(event.startsWith('client-') ? { data } : unwrap(data)),
      ...(userId === undefined ? null : { userId }),
    })
  }

  // From CoreClient: the connection closed; it subscribes again on the next one.
  reset() {
    this.#subscribed = false
    this.#requested = false
    this.members.clear()
  }

  // From CoreClient: a refusal (no authorizer, a failed authorization, the server's error).
  fail(code: number | undefined, message: string) {
    this.#emit({
      event: 'pusher:error',
      channel: this.name,
      data: code === undefined ? { message } : { code, message },
    })
  }

  #emit(event: ChannelEvent) {
    for (const name of [event.event, '*']) {
      for (const handler of this.#handlers.get(name) ?? []) {
        handler(event)
      }
    }
  }
}
