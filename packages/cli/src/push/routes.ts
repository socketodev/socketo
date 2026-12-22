// The public API as http-api.md, start.md → Register the device describes it, over the in-memory state.

import { HttpError } from './http.ts'
import type { Route } from './http.ts'
import type { Hub } from './hub.ts'
import type { Json, JsonObject } from './json.ts'
import { readPublish } from './publish.ts'
import type { PushTarget, State } from './state.ts'
import {
  TOPIC,
  USER_ID,
  oneOf,
  onlyKeys,
  optionalBoolean,
  record,
  text,
  uuid,
} from './validate.ts'

const DEVICE_BODY_BYTES = 8192
const RECEIPTS_BODY_BYTES = 16_384
const MAX_RECEIPTS = 100
const MAX_IMPORT_DEVICES = 100
const PUSH_TARGET_KEYS = ['token', 'provider', 'sandbox']

type Path = ReadonlyArray<string | number>

// start.md → Register the device: provider defaults to fcm; sandbox counts for APNs tokens only.
function pushTarget(body: JsonObject, path: Path = []): PushTarget {
  const token = text(body.token, [...path, 'token'], { min: 1, max: 4096 })
  const provider =
    body.provider === undefined
      ? 'fcm'
      : oneOf(body.provider, ['fcm', 'apns'], [...path, 'provider'])
  const sandbox = optionalBoolean(body.sandbox, [...path, 'sandbox']) ?? false
  return { token, provider, sandbox: provider === 'apns' && sandbox }
}

// A device's platform and push target, among the body's other allowed keys.
function newDevice(
  fields: JsonObject,
  otherKeys: ReadonlyArray<string> = [],
  path: Path = [],
) {
  onlyKeys(fields, [...otherKeys, 'platform', ...PUSH_TARGET_KEYS], path)
  const platform = oneOf(
    fields.platform,
    ['android', 'ios'],
    [...path, 'platform'],
  )
  const target = pushTarget(fields, path)
  if (target.provider === 'apns' && platform !== 'ios') {
    throw new HttpError(400, 'provider apns is for ios only', path)
  }
  return { platform, target }
}

function importedDevice(value: Json | undefined, path: Path = []) {
  const fields = record(value, path)
  const userId = text(fields.userId, [...path, 'userId'], USER_ID)
  return { userId, ...newDevice(fields, ['userId'], path) }
}

// One device, or { devices: [...] }: a batch is checked whole before anything is imported.
function readImport(value: Json | undefined) {
  const body = record(value)
  if (!('devices' in body)) {
    return { batch: false, devices: [importedDevice(body)] }
  }
  onlyKeys(body, ['devices'])
  const { devices } = body
  if (
    !Array.isArray(devices) ||
    devices.length < 1 ||
    devices.length > MAX_IMPORT_DEVICES
  ) {
    throw new HttpError(400, `Expected 1–${MAX_IMPORT_DEVICES} devices`, [
      'devices',
    ])
  }
  return {
    batch: true,
    devices: devices.map((device, index) =>
      importedDevice(device, ['devices', index]),
    ),
  }
}

function param(value: string | undefined): string {
  return value ?? ''
}

export function apiRoutes(state: State, hub: Hub): Array<Route> {
  return [
    {
      method: 'POST',
      path: /^\/publish$/,
      auth: 'server',
      handle: ({ body }) => {
        const { batch, publications } = readPublish(body)
        for (const publication of publications) {
          hub.publish(publication)
        }
        const eventIds = publications.map((publication) => publication.eventId)
        return {
          status: 202,
          data: batch ? { eventIds } : { eventId: eventIds[0] },
        }
      },
    },
    {
      method: 'GET',
      path: /^\/ws$/,
      auth: 'public',
      handle: () => {
        throw new HttpError(426, 'Expected a WebSocket upgrade')
      },
    },
    // The local server's own: what would have been pushed, newest last.
    {
      method: 'GET',
      path: /^\/local\/pushes$/,
      auth: 'local',
      handle: ({ query }) => {
        const eventId = query.get('eventId')
        return {
          status: 200,
          data: hub.pushes.filter(
            (push) => eventId === null || push.eventId === eventId,
          ),
        }
      },
    },
    {
      method: 'POST',
      path: /^\/devices$/,
      auth: 'user',
      maxBody: DEVICE_BODY_BYTES,
      handle: ({ body, userId }) => {
        const { platform, target } = newDevice(record(body))
        return {
          status: 201,
          data: { deviceId: state.registerDevice(userId, platform, target) },
        }
      },
    },
    {
      method: 'POST',
      path: /^\/devices\/import$/,
      auth: 'server',
      handle: ({ body }) => {
        const { batch, devices } = readImport(body)
        const deviceIds = devices.map(({ userId, platform, target }) =>
          state.importDevice(userId, platform, target),
        )
        return {
          status: 201,
          data: batch ? { deviceIds } : { deviceId: deviceIds[0] },
        }
      },
    },
    {
      method: 'PUT',
      path: /^\/devices\/([^/]+)$/,
      auth: 'user',
      maxBody: DEVICE_BODY_BYTES,
      handle: ({ params, body, userId }) => {
        const deviceId = uuid(param(params[0]), ['deviceId'])
        const fields = record(body)
        onlyKeys(fields, PUSH_TARGET_KEYS)
        if (!state.updateDevice(userId, deviceId, pushTarget(fields))) {
          throw new HttpError(
            404,
            'No such device of this user (or apns on android)',
          )
        }
        return null
      },
    },
    {
      method: 'DELETE',
      path: /^\/devices\/([^/]+)$/,
      auth: 'user',
      handle: ({ params, userId }) => {
        state.unregisterDevice(userId, uuid(param(params[0]), ['deviceId']))
        return null
      },
    },
    {
      method: 'DELETE',
      path: /^\/users\/([^/]+)\/devices(?:\/([^/]+))?$/,
      auth: 'server',
      handle: ({ params }) => {
        const userId = text(params[0], ['uid'], USER_ID)
        const deviceId = params[1]
        if (deviceId === undefined) {
          state.unregisterUserDevices(userId)
        } else {
          state.unregisterDevice(userId, uuid(deviceId, ['deviceId']))
        }
        return null
      },
    },
    ...(['PUT', 'DELETE'] as const).map((method): Route => ({
      method,
      path: /^\/topics\/([^/]+)\/subscribers\/([^/]+)$/,
      auth: 'server',
      handle: ({ params }) => {
        const topic = text(params[0], ['topic'], { pattern: TOPIC })
        const userId = text(params[1], ['uid'], USER_ID)
        if (method === 'PUT') {
          state.subscribe(topic, userId)
        } else {
          state.unsubscribe(topic, userId)
        }
        return null
      },
    })),
    {
      method: 'POST',
      path: /^\/receipts$/,
      auth: 'user',
      maxBody: RECEIPTS_BODY_BYTES,
      handle: ({ body, userId }) => {
        const fields = record(body)
        onlyKeys(fields, ['opened'])
        const { opened } = fields
        if (
          !Array.isArray(opened) ||
          opened.length < 1 ||
          opened.length > MAX_RECEIPTS
        ) {
          throw new HttpError(400, `Expected 1–${MAX_RECEIPTS} eventIds`, [
            'opened',
          ])
        }
        const eventIds = opened.map((eventId, index) =>
          text(eventId, ['opened', index], { min: 1 }),
        )
        // eslint-disable-next-line no-console -- the local server's log is its terminal
        console.log(`opened ${eventIds.join(' ')} by ${userId}`)
        return null
      },
    },
  ]
}
