// Publish bodies (http-api.md → Publish an event), checked as Socketo checks them: unknown keys are errors.

import { randomUUID } from 'node:crypto'

import { isValidChannelName } from '@socketo/core'

import { HttpError } from './http.ts'
import type { Json, JsonObject } from './json.ts'
import {
  NAME,
  TOPIC,
  USER_ID,
  onlyKeys,
  optionalBoolean,
  record,
  text,
} from './validate.ts'

const MAX_EVENT_BYTES = 4096
const MAX_BATCH_EVENTS = 100

type Path = ReadonlyArray<string | number>

export interface PushContent {
  readonly title: string
  readonly body: string
  readonly category?: string
  // Push every device, even of a connected user.
  readonly always?: boolean
}

// A PushContent while it is built.
type PushContentDraft = { -readonly [K in keyof PushContent]: PushContent[K] }

export interface Publication {
  readonly to:
    | { readonly userId: string }
    | { readonly topic: string }
    | { readonly channel: string }
  readonly event: string
  readonly data: JsonObject
  readonly push?: PushContent
  readonly eventId: string
  readonly ts: number
}

export interface PublishRequest {
  readonly batch: boolean
  readonly publications: ReadonlyArray<Publication>
}

function target(value: Json | undefined, path: Path): Publication['to'] {
  const to = record(value, path)
  onlyKeys(to, ['userId', 'topic', 'channel'], path)
  const given = [to.userId, to.topic, to.channel].filter(
    (key) => key !== undefined,
  )
  if (given.length !== 1) {
    throw new HttpError(
      400,
      'Expected exactly one of userId, topic or channel',
      path,
    )
  }
  if (to.channel !== undefined) {
    const channel = text(to.channel, [...path, 'channel'])
    if (!isValidChannelName(channel)) {
      throw new HttpError(400, 'Invalid channel name', [...path, 'channel'])
    }
    return { channel }
  }
  return to.userId === undefined
    ? { topic: text(to.topic, [...path, 'topic'], { pattern: TOPIC }) }
    : { userId: text(to.userId, [...path, 'userId'], USER_ID) }
}

function pushContent(
  value: Json | undefined,
  path: Path,
): PushContent | undefined {
  if (value === undefined) {
    return undefined
  }
  const push = record(value, path)
  onlyKeys(push, ['title', 'body', 'category', 'always'], path)
  const content: PushContentDraft = {
    title: text(push.title, [...path, 'title']),
    body: text(push.body, [...path, 'body']),
  }
  if (push.category !== undefined) {
    content.category = text(push.category, [...path, 'category'], {
      pattern: NAME,
    })
  }
  const always = optionalBoolean(push.always, [...path, 'always'])
  if (always !== undefined) {
    content.always = always
  }
  return content
}

// shortcut: stops at the first mistake, where Socketo lists all of them; enough for local work.
function publication(
  value: Json | undefined,
  path: Path,
  ts: number,
): Publication {
  const body = record(value, path)
  onlyKeys(body, ['to', 'event', 'data', 'push', 'eventId'], path)
  const to = target(body.to, [...path, 'to'])
  const event = text(body.event, [...path, 'event'], { pattern: NAME })
  if (event.startsWith('socketo:')) {
    throw new HttpError(400, 'The socketo: prefix is reserved', [
      ...path,
      'event',
    ])
  }
  const data = record(body.data, [...path, 'data'])
  const push = pushContent(body.push, [...path, 'push'])
  if (push !== undefined && 'channel' in to) {
    throw new HttpError(400, 'A channel gets no push', [...path, 'push'])
  }
  const eventId =
    body.eventId === undefined
      ? `evt_${randomUUID().replaceAll('-', '')}`
      : text(body.eventId, [...path, 'eventId'], { min: 1, max: 64 })
  // The FCM payload limit, per event in a batch too.
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_EVENT_BYTES) {
    throw new HttpError(
      400,
      `Event is over ${MAX_EVENT_BYTES} bytes as JSON`,
      path,
    )
  }
  // The APNs limit, whose body holds data as JSON text: its quotes are escaped.
  if (push !== undefined) {
    const notification = {
      aps: {
        alert: { title: push.title, body: push.body },
        category: push.category,
      },
      eventId,
      event,
      payload: JSON.stringify(data),
      topic: 'topic' in to ? to.topic : undefined,
    }
    if (Buffer.byteLength(JSON.stringify(notification)) > MAX_EVENT_BYTES) {
      throw new HttpError(
        400,
        `The notification is over ${MAX_EVENT_BYTES} bytes with data as JSON text`,
        path,
      )
    }
  }
  return push === undefined
    ? { to, event, data, eventId, ts }
    : { to, event, data, push, eventId, ts }
}

// One event, or { events: [...] }: a batch is checked whole before anything is delivered.
export function readPublish(value: Json | undefined): PublishRequest {
  const ts = Date.now()
  const body = record(value)
  if (!('events' in body)) {
    return { batch: false, publications: [publication(body, [], ts)] }
  }
  onlyKeys(body, ['events'], [])
  const { events } = body
  if (
    !Array.isArray(events) ||
    events.length < 1 ||
    events.length > MAX_BATCH_EVENTS
  ) {
    throw new HttpError(400, `Expected 1–${MAX_BATCH_EVENTS} events`, [
      'events',
    ])
  }
  return {
    batch: true,
    publications: events.map((event, index) =>
      publication(event, ['events', index], ts),
    ),
  }
}
