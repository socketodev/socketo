import { verifyChannelAuth, verifySigninAuth } from './auth'
import {
  createErrorMessage,
  parseMessage,
  parsePresenceMember,
  serializeMessage,
} from './messages'
import type { IncomingMessage, OutgoingMessage } from './messages'
import type {
  AppPolicy,
  BatchEventPayload,
  BatchTriggerResult,
  BroadcastEvent,
  ChannelAttributes,
  ChannelOccupancy,
  ChannelQueryResponse,
  ChannelsQueryResponse,
  EventPayload,
  JsonValue,
  PresenceData,
  RealtimeConnection,
  RealtimeHooks,
  SessionState,
  SocketSummary,
  TriggerResult,
  UserInfo,
} from './types'
import {
  isPresenceChannel,
  isProtectedChannel,
  isRecord,
  isServerToUserChannel,
  isUnsupportedChannel,
  isValidChannelName,
  isValidEventName,
  stringValue,
} from './validation'

// One namespace per app, all in memory, synchronous: a Durable Object runs it on one thread, so
// nothing interleaves and no message waits on another. What a server must keep across hibernation is
// each socket's SessionState, handed to RealtimeConnection.save whenever it changes (not on every
// message); restore() rebuilds the indexes from them.

type Presence = { userId: string; info: UserInfo }

type Session = {
  id: string
  connection: RealtimeConnection
  // Every subscribed channel; a presence channel holds its membership.
  channels: Map<string, Presence | null>
  user?: Presence
  // Client events in the current second, for the rate limit.
  clientEventSecond: number
  clientEventCount: number
}

type Member = { sessions: Set<Session>; info: UserInfo }

// Pusher's documented limits (Pusher Channels docs → Limits).
const MAX_CHANNELS_PER_CONNECTION = 50
const MAX_PRESENCE_MEMBERS = 100
const MAX_PRESENCE_USER_ID_LENGTH = 128
const MAX_PRESENCE_USER_INFO_BYTES = 1024
const MAX_CLIENT_EVENT_BYTES = 10_240
const MAX_CLIENT_EVENTS_PER_SECOND = 10
// A frame larger than any valid message (a 10 KiB event, escaped) is dropped before parsing.
const MAX_FRAME_BYTES = 32_768
const SERVER_TO_USER_PREFIX = '#server-to-user-'

const encoder = new TextEncoder()

function byteLength(value: string) {
  return encoder.encode(value).byteLength
}

export class RealtimeNamespace {
  private policy: AppPolicy
  private readonly hooks: RealtimeHooks
  private readonly sessions = new Map<string, Session>()
  private readonly channels = new Map<string, Set<Session>>()
  private readonly presence = new Map<string, Map<string, Member>>()
  // A user's sessions, signed in or presence members, with how many of those ties each has.
  private readonly users = new Map<string, Map<Session, number>>()

  constructor(policy: AppPolicy, hooks: RealtimeHooks = {}) {
    this.policy = { ...policy }
    this.hooks = hooks
  }

  public updatePolicy(policy: AppPolicy) {
    this.policy = { ...policy }
  }

  public connect(connection: RealtimeConnection) {
    this.sessions.set(connection.id, newSession(connection))
  }

  // After hibernation: no hooks fire and nothing is sent, the state was already announced.
  public restore(connection: RealtimeConnection, state: SessionState) {
    const session = newSession(connection)
    this.sessions.set(connection.id, session)
    if (state.user) {
      this.signIn(session, state.user[0], state.user[1])
    }
    for (const channel of state.channels) {
      if (!isUnsupportedChannel(channel)) {
        this.join(session, channel, null)
      }
    }
    for (const [channel, userId, index] of state.presence ?? []) {
      if (!isPresenceChannel(channel)) {
        continue
      }
      this.join(session, channel, { userId, info: state.infos?.[index] ?? {} })
    }
  }

  public receive(socketId: string, rawMessage: string) {
    const session = this.sessions.get(socketId)
    if (!session) {
      return
    }

    let message: IncomingMessage
    try {
      if (rawMessage.length > MAX_FRAME_BYTES) {
        throw new Error('too large')
      }
      message = parseMessage(rawMessage)
    } catch {
      this.sendError(session, 4300, 'Invalid message format')
      return
    }

    switch (message.event) {
      case 'pusher:ping':
        this.send(session, { event: 'pusher:pong', data: {} })
        return
      case 'pusher:pong':
        return
      case 'pusher:signin':
        this.handleSignin(session, message.data)
        return
      case 'pusher:subscribe':
        this.handleSubscribe(session, message.data)
        return
      case 'pusher:unsubscribe': {
        const data = isRecord(message.data) ? message.data : {}
        const channel = stringValue(data.channel)
        if (channel && session.channels.has(channel)) {
          this.leave(session, channel)
          this.save(session)
        }
        return
      }
    }

    if (message.event.startsWith('client-')) {
      this.handleClientEvent(session, message)
      return
    }
    this.sendError(session, 4009, 'Event not supported')
  }

  public disconnect(socketId: string) {
    const session = this.sessions.get(socketId)
    if (!session) {
      return
    }
    this.sessions.delete(socketId)
    for (const channel of session.channels.keys()) {
      this.leave(session, channel)
    }
    if (session.user) {
      this.untie(session.user.userId, session)
    }
  }

  // Serialized once, sent to every subscriber but exceptId.
  public broadcast(event: BroadcastEvent): number {
    const sessions = this.channels.get(event.channel)
    if (!sessions) {
      return 0
    }
    const outgoing: OutgoingMessage = {
      event: event.event,
      channel: event.channel,
      data: event.data,
    }
    if (event.userId) {
      outgoing.user_id = event.userId
    }
    const message = serializeMessage(outgoing)
    let recipients = 0
    for (const session of sessions) {
      if (session.id === event.exceptId) {
        continue
      }
      this.sendRaw(session, message)
      recipients += 1
    }
    return recipients
  }

  public trigger(payload: EventPayload): TriggerResult {
    const channels =
      payload.channels ?? (payload.channel ? [payload.channel] : [])
    let recipientCount = 0
    for (const channel of channels) {
      recipientCount += isServerToUserChannel(channel)
        ? this.sendToUser(
            channel.slice(SERVER_TO_USER_PREFIX.length),
            payload.name,
            payload.data,
          ).sent
        : this.broadcast({
            channel,
            event: payload.name,
            data: payload.data,
            exceptId: payload.socket_id,
          })
    }
    if (!payload.info) {
      return { recipientCount }
    }
    const info = payload.info
    return {
      recipientCount,
      channels: ownRecord(
        channels.map((channel) => [channel, this.attributes(channel, info)]),
      ),
    }
  }

  public triggerBatch(payload: BatchEventPayload): BatchTriggerResult {
    for (const item of payload.batch) {
      this.trigger({
        name: item.name,
        channel: item.channel,
        data: item.data,
        socket_id: item.socket_id,
      })
    }
    return {
      batch: payload.batch.map((item) =>
        item.info ? this.attributes(item.channel, item.info) : {},
      ),
    }
  }

  public getSession(socketId: string): SessionState | undefined {
    const session = this.sessions.get(socketId)
    return session && encodeState(session)
  }

  public getAllSessions(): Array<SocketSummary> {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      channels: [...session.channels.keys()],
      userId: session.user?.userId,
    }))
  }

  public getSocketCount() {
    return this.sessions.size
  }

  public getChannelsCount() {
    return this.channels.size
  }

  public getUsersCount() {
    return this.users.size
  }

  public getChannelsWithInfo(): Map<
    string,
    { subscription_count: number; user_count: number }
  > {
    return new Map(
      [...this.channels].map(([channel, sessions]) => [
        channel,
        {
          subscription_count: sessions.size,
          user_count: this.presence.get(channel)?.size ?? 0,
        },
      ]),
    )
  }

  public getChannel(channel: string): ChannelOccupancy | null {
    const sessions = this.channels.get(channel)
    if (!sessions) {
      return null
    }
    return {
      occupied: true,
      user_count: this.presence.get(channel)?.size ?? 0,
      subscription_count: sessions.size,
    }
  }

  public getChannelUsers(channel: string): Array<{ id: string }> | null {
    if (!isPresenceChannel(channel)) {
      return null
    }
    return [...(this.presence.get(channel)?.keys() ?? [])].map((id) => ({ id }))
  }

  public queryChannels(options?: {
    filterByPrefix?: string
    info?: string
  }): ChannelsQueryResponse {
    const prefix = options?.filterByPrefix
    const entries: Array<[string, ChannelAttributes]> = []
    for (const channel of this.channels.keys()) {
      if (prefix && !channel.startsWith(prefix)) {
        continue
      }
      entries.push([channel, this.attributes(channel, options?.info)])
    }
    return { channels: ownRecord(entries) }
  }

  public queryChannel(
    channel: string,
    options?: { info?: string },
  ): ChannelQueryResponse | null {
    if (!this.channels.has(channel)) {
      return null
    }
    return { occupied: true, ...this.attributes(channel, options?.info) }
  }

  // The ids of the connections the user is signed in on.
  public getUserSocketIds(userId: string): Array<string> {
    return [...(this.users.get(userId)?.keys() ?? [])].map(
      (session) => session.id,
    )
  }

  public queryChannelUsers(channel: string): Array<{ id: string }> | null {
    return this.getChannelUsers(channel)
  }

  // Pusher closes them with 4200: the client reconnects, and the app's auth endpoint refuses it.
  public terminateUserConnections(userId: string) {
    for (const session of this.users.get(userId)?.keys() ?? []) {
      try {
        session.connection.close(4200, 'Terminated by server')
      } catch {
        // Already closed.
      }
      this.disconnect(session.id)
    }
  }

  public sendToUser(userId: string, event: string, data: JsonValue) {
    const message = serializeMessage({
      event,
      channel: `${SERVER_TO_USER_PREFIX}${userId}`,
      data,
    })
    let sent = 0
    for (const session of this.users.get(userId)?.keys() ?? []) {
      if (session.user?.userId !== userId) {
        continue
      }
      this.sendRaw(session, message)
      sent += 1
    }
    return { sent }
  }

  private handleSignin(session: Session, rawData: JsonValue | undefined) {
    const data = isRecord(rawData) ? rawData : {}
    const auth = stringValue(data.auth)
    const userData = stringValue(data.user_data)
    if (!auth || !userData) {
      this.sendError(
        session,
        4009,
        'Invalid signin data: auth and user_data required',
      )
      return
    }
    if (!verifySigninAuth(session.id, userData, auth, this.policy)) {
      this.sendError(session, 4009, 'Invalid signin signature')
      return
    }

    let parsed: JsonValue
    try {
      // SAFETY: JSON.parse returns JSON values.
      parsed = JSON.parse(userData) as JsonValue
    } catch {
      this.sendError(session, 4009, 'Invalid user_data JSON')
      return
    }
    const userId = isRecord(parsed) ? stringValue(parsed.id) : undefined
    if (!isRecord(parsed) || !userId) {
      this.sendError(session, 4009, 'user_data must contain an id field')
      return
    }
    if (session.user && session.user.userId !== userId) {
      this.sendError(
        session,
        4009,
        'Connection is already associated with a different user',
      )
      return
    }

    const info = isRecord(parsed.user_info) ? parsed.user_info : {}
    this.completeSignin(session, userId, info, userData)
  }

  // Signs a connection in without pusher:signin, for a server that authenticated the user itself
  // (a token or a session cookie at the upgrade). It checks nothing: the caller must have.
  // The client gets pusher:signin_success as after its own signin. False when the socket is
  // unknown, signed in as someone else, or over the state limit (then it got pusher:error).
  public signInVerified(socketId: string, userId: string, info: UserInfo = {}) {
    const session = this.sessions.get(socketId)
    if (!session || (session.user && session.user.userId !== userId)) {
      return false
    }
    const userData = JSON.stringify({ id: userId, user_info: info })
    return this.completeSignin(session, userId, info, userData)
  }

  private completeSignin(
    session: Session,
    userId: string,
    info: UserInfo,
    userData: string,
  ) {
    const state = encodeState(session, { user: { userId, info } })
    if (this.overBudget(state)) {
      this.sendError(session, 4300, 'Connection state limit reached')
      return false
    }
    if (session.connection.save?.(state) === false) {
      return false
    }
    const isNew = !session.user
    if (session.user) {
      session.user.info = info
    } else {
      this.signIn(session, userId, info)
    }
    this.send(session, {
      event: 'pusher:signin_success',
      data: { user_data: userData },
    })
    if (isNew) {
      this.emit(() => this.hooks.onSignin?.(userId, session.id))
    }
    return true
  }

  private handleSubscribe(session: Session, rawData: JsonValue | undefined) {
    const data = isRecord(rawData) ? rawData : {}
    const channel = stringValue(data.channel)
    const auth = stringValue(data.auth)
    const channelData = stringValue(data.channel_data)

    if (!channel || !isValidChannelName(channel)) {
      this.sendError(session, 4009, 'Invalid channel name', channel)
      return
    }
    if (isUnsupportedChannel(channel)) {
      this.sendError(session, 4300, 'Unsupported channel type', channel)
      return
    }
    if (session.channels.has(channel)) {
      this.sendSubscriptionSucceeded(session, channel)
      return
    }
    if (isServerToUserChannel(channel)) {
      // Not stored: sendToUser reaches a signed-in user's sockets without it.
      if (
        session.user?.userId !== channel.slice(SERVER_TO_USER_PREFIX.length)
      ) {
        this.sendError(
          session,
          4009,
          'User not signed in or user ID mismatch',
          channel,
        )
        return
      }
      this.sendSubscriptionSucceeded(session, channel)
      return
    }
    if (isProtectedChannel(channel)) {
      if (!auth) {
        this.sendError(
          session,
          4009,
          'Auth string required for protected channel',
          channel,
        )
        return
      }
      const signed = isPresenceChannel(channel) ? channelData : undefined
      if (!verifyChannelAuth(session.id, channel, auth, this.policy, signed)) {
        this.sendError(session, 4009, 'Invalid channel auth signature', channel)
        return
      }
    }

    let membership: Presence | null = null
    if (isPresenceChannel(channel)) {
      membership = this.presenceMember(session, channel, channelData)
      if (!membership) {
        return
      }
    }
    if (session.channels.size >= MAX_CHANNELS_PER_CONNECTION) {
      this.sendError(session, 4300, 'Channel limit reached', channel)
      return
    }
    const state = encodeState(session, { channel, membership })
    if (this.overBudget(state)) {
      this.sendError(session, 4300, 'Connection state limit reached', channel)
      return
    }

    if (session.connection.save?.(state) === false) {
      return
    }
    this.join(session, channel, membership, true)
  }

  // The member a presence subscription adds, or null after sending why not.
  private presenceMember(
    session: Session,
    channel: string,
    channelData: string | undefined,
  ): Presence | null {
    let member: Presence
    if (channelData !== undefined) {
      let parsed: JsonValue
      try {
        // SAFETY: JSON.parse returns JSON values.
        parsed = JSON.parse(channelData) as JsonValue
      } catch {
        parsed = null
      }
      const fromData = parsePresenceMember(parsed)
      if (
        !fromData ||
        (session.user && fromData.userId !== session.user.userId)
      ) {
        this.sendError(session, 4009, 'Invalid presence channel_data', channel)
        return null
      }
      member = { userId: fromData.userId, info: fromData.userInfo }
    } else if (session.user) {
      member = { userId: session.user.userId, info: session.user.info }
    } else {
      this.sendError(
        session,
        4009,
        'channel_data is required for presence channels',
        channel,
      )
      return null
    }

    if (
      member.userId.length === 0 ||
      member.userId.length > MAX_PRESENCE_USER_ID_LENGTH
    ) {
      this.sendError(session, 4300, 'Presence user ID limit exceeded', channel)
      return null
    }
    const bytes = byteLength(
      JSON.stringify({ user_id: member.userId, user_info: member.info }),
    )
    if (bytes > MAX_PRESENCE_USER_INFO_BYTES) {
      this.sendError(
        session,
        4300,
        'Presence user object limit exceeded',
        channel,
      )
      return null
    }
    const members = this.presence.get(channel)
    if (
      !members?.has(member.userId) &&
      (members?.size ?? 0) >= MAX_PRESENCE_MEMBERS
    ) {
      this.sendError(session, 4300, 'Presence member limit reached', channel)
      return null
    }
    return member
  }

  private handleClientEvent(session: Session, message: IncomingMessage) {
    const channel = message.channel
    if (!isValidEventName(message.event)) {
      return
    }
    if (!channel || !isProtectedChannel(channel)) {
      this.sendError(
        session,
        4009,
        'Client events are only allowed on private or presence channels',
        channel,
      )
      return
    }
    if (!this.policy.enableClientEvents) {
      this.sendError(session, 4009, 'Client events are not enabled', channel)
      return
    }
    if (!session.channels.has(channel)) {
      return
    }

    const second = Math.floor(Date.now() / 1000)
    if (session.clientEventSecond !== second) {
      session.clientEventSecond = second
      session.clientEventCount = 0
    }
    session.clientEventCount += 1
    if (session.clientEventCount > MAX_CLIENT_EVENTS_PER_SECOND) {
      this.sendError(session, 4301, 'Client event rate limit exceeded', channel)
      return
    }
    const data = message.data ?? {}
    const serialized = stringValue(data) ?? JSON.stringify(data)
    if (byteLength(serialized) > MAX_CLIENT_EVENT_BYTES) {
      this.sendError(session, 4300, 'Client event payload too large', channel)
      return
    }

    const event: BroadcastEvent = {
      channel,
      event: message.event,
      data: serialized,
      exceptId: session.id,
    }
    const membership = session.channels.get(channel)
    if (membership) {
      event.userId = membership.userId
    }
    this.broadcast(event)
    this.emit(() => this.hooks.onClientEvent?.(event))
  }

  // Adds the session to the channel. `announce` sends the subscription and fires the hooks and
  // member_added; restore() leaves it off.
  private join(
    session: Session,
    channel: string,
    membership: Presence | null,
    announce = false,
  ) {
    session.channels.set(channel, membership)
    let sessions = this.channels.get(channel)
    const occupied = sessions !== undefined
    if (!sessions) {
      sessions = new Set()
      this.channels.set(channel, sessions)
    }
    sessions.add(session)

    let newMember = false
    if (membership) {
      let members = this.presence.get(channel)
      if (!members) {
        members = new Map()
        this.presence.set(channel, members)
      }
      const member = members.get(membership.userId)
      if (member) {
        member.sessions.add(session)
      } else {
        members.set(membership.userId, {
          sessions: new Set([session]),
          info: membership.info,
        })
        newMember = true
      }
      this.tie(membership.userId, session)
    }

    if (!announce) {
      return
    }
    this.sendSubscriptionSucceeded(session, channel)
    if (!occupied) {
      this.emit(() => this.hooks.onChannelOccupied?.(channel))
    }
    if (membership && newMember) {
      this.broadcast({
        channel,
        event: 'pusher_internal:member_added',
        data: { user_id: membership.userId, user_info: membership.info },
        exceptId: session.id,
      })
      this.emit(() => this.hooks.onMemberAdded?.(channel, membership.userId))
    }
  }

  private leave(session: Session, channel: string) {
    const membership = session.channels.get(channel)
    session.channels.delete(channel)
    const sessions = this.channels.get(channel)
    sessions?.delete(session)

    if (membership) {
      this.untie(membership.userId, session)
      const members = this.presence.get(channel)
      const member = members?.get(membership.userId)
      member?.sessions.delete(session)
      if (member && member.sessions.size > 0) {
        // The member's info is its first remaining socket's.
        const next = member.sessions.values().next().value
        member.info = next?.channels.get(channel)?.info ?? member.info
      } else if (members && member) {
        members.delete(membership.userId)
        if (members.size === 0) {
          this.presence.delete(channel)
        }
        this.broadcast({
          channel,
          event: 'pusher_internal:member_removed',
          data: { user_id: membership.userId },
          exceptId: session.id,
        })
        this.emit(() =>
          this.hooks.onMemberRemoved?.(channel, membership.userId),
        )
      }
    }

    if (sessions?.size === 0) {
      this.channels.delete(channel)
      this.emit(() => this.hooks.onChannelVacated?.(channel))
    }
  }

  private signIn(session: Session, userId: string, info: UserInfo) {
    session.user = { userId, info }
    this.tie(userId, session)
  }

  private tie(userId: string, session: Session) {
    let sessions = this.users.get(userId)
    if (!sessions) {
      sessions = new Map()
      this.users.set(userId, sessions)
    }
    sessions.set(session, (sessions.get(session) ?? 0) + 1)
  }

  private untie(userId: string, session: Session) {
    const sessions = this.users.get(userId)
    const count = sessions?.get(session) ?? 0
    if (count > 1) {
      sessions?.set(session, count - 1)
    } else {
      sessions?.delete(session)
    }
    if (sessions?.size === 0) {
      this.users.delete(userId)
    }
  }

  private overBudget(state: SessionState) {
    const max = this.policy.maxSessionBytes
    return max !== undefined && byteLength(JSON.stringify(state)) > max
  }

  private save(session: Session) {
    session.connection.save?.(encodeState(session))
  }

  // Only the requested attributes that apply: user_count to presence channels,
  // subscription_count to the others (Pusher's channel attributes).
  private attributes(channel: string, info: string | undefined) {
    const requested = new Set(info?.split(',').map((value) => value.trim()))
    const attributes: ChannelAttributes = {}
    const sessions = this.channels.get(channel)
    if (!sessions) {
      return attributes
    }
    if (isPresenceChannel(channel)) {
      if (requested.has('user_count')) {
        attributes.user_count = this.presence.get(channel)?.size ?? 0
      }
    } else if (requested.has('subscription_count')) {
      attributes.subscription_count = sessions.size
    }
    return attributes
  }

  private sendSubscriptionSucceeded(session: Session, channel: string) {
    this.send(session, {
      event: 'pusher_internal:subscription_succeeded',
      channel,
      data: isPresenceChannel(channel) ? this.presenceData(channel) : {},
    })
  }

  private presenceData(channel: string): PresenceData {
    const members = [...(this.presence.get(channel) ?? [])]
    return {
      presence: {
        ids: members.map(([id]) => id),
        hash: ownRecord(members.map(([id, member]) => [id, member.info])),
        count: members.length,
      },
    }
  }

  private sendError(
    session: Session,
    code: number,
    message: string,
    channel?: string,
  ) {
    this.send(session, createErrorMessage(code, message, channel))
  }

  private send(session: Session, message: OutgoingMessage) {
    this.sendRaw(session, serializeMessage(message))
  }

  private sendRaw(session: Session, message: string) {
    try {
      session.connection.send(message)
    } catch {
      // A socket that cannot be written to is gone: no more broadcasts, counts or presence for it.
      session.connection.close(4200, 'Send failed')
      this.disconnect(session.id)
    }
  }

  // Hooks must not break delivery.
  private emit(call: () => void) {
    try {
      call()
    } catch {
      // Ignored.
    }
  }
}

function newSession(connection: RealtimeConnection): Session {
  return {
    id: connection.id,
    connection,
    channels: new Map(),
    clientEventSecond: 0,
    clientEventCount: 0,
  }
}

// The session as a server stores it, with an optional change applied. Presence infos are listed once
// and referenced by index: one user in several presence channels usually has the same info.
function encodeState(
  session: Session,
  change?:
    | { channel: string; membership: Presence | null }
    | { user: Presence },
): SessionState {
  const user = change && 'user' in change ? change.user : session.user
  const entries = [...session.channels]
  if (change && 'channel' in change) {
    entries.push([change.channel, change.membership])
  }

  const state: SessionState = { id: session.id, channels: [] }
  if (user) {
    state.user = [user.userId, user.info]
  }
  const infos: Array<UserInfo> = []
  const indexes = new Map<string, number>()
  for (const [channel, membership] of entries) {
    if (!membership) {
      state.channels.push(channel)
      continue
    }
    const key = JSON.stringify(membership.info)
    let index = indexes.get(key)
    if (index === undefined) {
      index = infos.push(membership.info) - 1
      indexes.set(key, index)
    }
    state.presence ??= []
    state.presence.push([channel, membership.userId, index])
  }
  if (infos.length > 0) {
    state.infos = infos
  }
  return state
}

// A plain object whose keys are user input: defineProperty keeps a key like '__proto__' an own
// property, and the object stays structured-clone safe for Durable Object RPC.
function ownRecord<T>(entries: Array<[string, T]>) {
  const record: Record<string, T> = {}
  for (const [key, value] of entries) {
    Object.defineProperty(record, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return record
}
