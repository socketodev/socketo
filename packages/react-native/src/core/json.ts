// JSON values and their checks, shared by the client and its channels.

export type Json =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json }

export interface JsonObject {
  readonly [key: string]: Json
}

export function isRecord(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function stringField(value: JsonObject, key: string) {
  const field = value[key]
  return typeof field === 'string' ? field : undefined
}

export function parseJson(text: string): Json | undefined {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- JSON.parse yields JSON values
    const value: Json = JSON.parse(text)
    return value
  } catch {
    return undefined
  }
}
