// Request checks: each failure is a 400 with the field's path (http-api.md → Errors).

import { HttpError } from './http.ts'
import { isJsonObject } from './json.ts'
import type { Json, JsonObject } from './json.ts'

type Path = ReadonlyArray<string | number>

export const USER_ID = { min: 1, max: 128 }
// Pusher's channel name characters: a topic is also the channel of its name.
export const TOPIC = /^[\w=@,.;-]{1,128}$/
export const NAME = /^[A-Za-z0-9_.:-]{1,64}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function record(value: Json | undefined, path: Path = []): JsonObject {
  if (!isJsonObject(value)) {
    throw new HttpError(400, 'Expected an object', path)
  }
  return value
}

// The Worker refuses unknown keys in every body (onExcessProperty: 'error').
export function onlyKeys(
  value: JsonObject,
  allowed: ReadonlyArray<string>,
  path: Path = [],
) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new HttpError(400, 'Unexpected key', [...path, key])
    }
  }
}

export function text(
  value: Json | undefined,
  path: Path,
  rule: {
    readonly min?: number
    readonly max?: number
    readonly pattern?: RegExp
  } = {},
): string {
  if (value === undefined) {
    throw new HttpError(400, 'Missing key', path)
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'Expected a string', path)
  }
  if (value.length < (rule.min ?? 0) || value.length > (rule.max ?? Infinity)) {
    throw new HttpError(
      400,
      `Expected ${rule.min ?? 0}–${rule.max ?? '∞'} characters`,
      path,
    )
  }
  if (rule.pattern !== undefined && !rule.pattern.test(value)) {
    throw new HttpError(
      400,
      `Expected a string matching ${rule.pattern.source}`,
      path,
    )
  }
  return value
}

export function oneOf<const T extends string>(
  value: Json | undefined,
  options: ReadonlyArray<T>,
  path: Path,
): T {
  const found = options.find((option) => option === value)
  if (found === undefined) {
    throw new HttpError(
      400,
      value === undefined ? 'Missing key' : `Expected ${options.join(' or ')}`,
      path,
    )
  }
  return found
}

export function optionalBoolean(
  value: Json | undefined,
  path: Path,
): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new HttpError(400, 'Expected a boolean', path)
  }
  return value
}

export function uuid(value: string, path: Path): string {
  return text(value, path, { pattern: UUID })
}
