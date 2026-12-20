// The HTTP side (http-api.md → Publish an event): routes under /v1/apps/{appId}, JSON in and out, errors as
// { status, errors }.

import type { IncomingMessage, ServerResponse } from 'node:http'

import { bearer, secretMatches, verifyUserToken } from './auth.ts'
import { parseJson } from './json.ts'
import type { Json } from './json.ts'

const MAX_BODY_BYTES = 400 * 1024

const ERROR_CODES = new Map([
  [400, 'bad_request'],
  [401, 'unauthorized'],
  [404, 'not_found'],
  [413, 'payload_too_large'],
  [426, 'upgrade_required'],
])

export interface ErrorItem {
  readonly code: string
  readonly message: string
  readonly path?: ReadonlyArray<string | number>
}

export class HttpError extends Error {
  readonly status: number
  readonly errors: ReadonlyArray<ErrorItem>

  constructor(
    status: number,
    message: string,
    path?: ReadonlyArray<string | number>,
  ) {
    super(message)
    this.status = status
    const code = ERROR_CODES.get(status) ?? 'error'
    this.errors = [
      path === undefined ? { code, message } : { code, message, path },
    ]
  }
}

export interface App {
  readonly appId: string
  readonly secret: string
}

export interface Request {
  // The path's groups, decoded; undefined for an optional group that did not match.
  readonly params: ReadonlyArray<string | undefined>
  readonly query: URLSearchParams
  // Parsed JSON; undefined when the request has no body.
  readonly body: Json | undefined
  // The token's sub on a user route.
  readonly userId: string
}

// A path segment, or null when its percent-encoding is malformed (decodeURIComponent throws).
export function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment)
  } catch {
    return null
  }
}

// A JSON body to send with `data`, or null for 204.
export type Reply = { readonly status: number; readonly data?: unknown } | null

export interface Route {
  readonly method: string
  // Matched against the path after /v1/apps/{appId}; groups become params.
  readonly path: RegExp
  // local: the local server's own route, outside /v1; public: under an app, without credentials.
  readonly auth: 'server' | 'user' | 'public' | 'local'
  // Bytes; 400 KB when not set (http-api.md → Publish an event).
  readonly maxBody?: number
  readonly handle: (request: Request) => Reply | Promise<Reply>
}

function send(res: ServerResponse, status: number, body?: unknown) {
  if (body === undefined) {
    res.writeHead(status).end()
    return
  }
  res
    .writeHead(status, { 'Content-Type': 'application/json' })
    .end(JSON.stringify(body))
}

async function readBody(
  req: IncomingMessage,
  max: number,
): Promise<Json | undefined> {
  const chunks: Array<Buffer> = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > max) {
      throw new HttpError(413, `Request body is larger than ${max} bytes`)
    }
    chunks.push(buffer)
  }
  if (size === 0) {
    return undefined
  }
  try {
    return parseJson(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON')
  }
}

function authorize(route: Route, req: IncomingMessage, app: App): string {
  const credential = bearer(req.headers.authorization)
  if (route.auth === 'server') {
    if (credential === '') {
      throw new HttpError(401, 'Missing Authorization: Bearer {appSecret}')
    }
    if (!secretMatches(credential, app.secret)) {
      throw new HttpError(401, 'Invalid credentials')
    }
    return ''
  }
  if (route.auth === 'user') {
    if (credential === '') {
      throw new HttpError(401, 'Missing Authorization: Bearer {userToken}')
    }
    const token = verifyUserToken(credential, app.appId, app.secret)
    if (!token.ok) {
      throw new HttpError(401, `Token rejected: ${token.reason}`)
    }
    return token.userId
  }
  return ''
}

async function dispatch(
  routes: ReadonlyArray<Route>,
  app: App,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const scoped = /^\/v1\/apps\/([^/]+)(\/.*)$/.exec(url.pathname)
  // Routes of the local server itself (captured pushes) live outside /v1.
  const [appId, rest] =
    scoped === null ? [undefined, url.pathname] : [scoped[1], scoped[2] ?? '']
  for (const route of routes) {
    const match = route.path.exec(rest)
    if (match === null || (route.auth === 'local') !== (appId === undefined)) {
      continue
    }
    if (route.method !== req.method) {
      continue
    }
    // An unknown app looks the same as wrong credentials (http-api.md → Errors).
    if (
      route.auth !== 'public' &&
      appId !== undefined &&
      decodeSegment(appId) !== app.appId
    ) {
      throw new HttpError(401, 'Invalid credentials')
    }
    const params = match
      .slice(1)
      .map((param: string | undefined) =>
        param === undefined ? undefined : decodeSegment(param),
      )
    if (params.includes(null)) {
      throw new HttpError(404, 'Not found')
    }
    const userId = authorize(route, req, app)
    const body = await readBody(req, route.maxBody ?? MAX_BODY_BYTES)
    const reply = await route.handle({
      params: params.map((param) => param ?? undefined),
      query: url.searchParams,
      body,
      userId,
    })
    if (reply === null) {
      send(res, 204)
    } else {
      send(res, reply.status, { data: reply.data ?? {}, meta: {} })
    }
    return
  }
  throw new HttpError(404, 'Not found')
}

export function handleHttp(routes: ReadonlyArray<Route>, app: App) {
  return (req: IncomingMessage, res: ServerResponse) => {
    dispatch(routes, app, req, res).catch((error: unknown) => {
      if (error instanceof HttpError) {
        send(res, error.status, { status: error.status, errors: error.errors })
        return
      }
      // eslint-disable-next-line no-console -- a local dev server reports its own bugs
      console.error(error)
      send(res, 500, {
        status: 500,
        errors: [{ code: 'internal', message: 'Internal error' }],
      })
    })
  }
}
