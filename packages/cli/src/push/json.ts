// Parsed JSON: what a request body, a token part or a socket message can hold.

export type Json = string | number | boolean | null | Array<Json> | JsonObject

export interface JsonObject {
  readonly [key: string]: Json | undefined
}

// Throws on invalid JSON, like JSON.parse.
export function parseJson(text: string): Json {
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- JSON.parse yields JSON values
  const value: Json = JSON.parse(text)
  return value
}

export function isJsonObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
