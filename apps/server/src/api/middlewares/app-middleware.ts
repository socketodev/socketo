import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'

import { getAppConfig } from '@/app-config'
import { serverStub } from '@/durable-objects/server-stub'
import type { HonoContext } from '@/types'

export const appMiddleware = createMiddleware<HonoContext>(async (c, next) => {
  const identifier = c.req.param('key') || c.req.param('app_id') || ''
  const config = await getAppConfig(c.env, identifier)
  if (!config) {
    throw new HTTPException(404, { message: 'App not found' })
  }

  c.set('app', {
    key: config.app.key,
    secret: config.app.secret,
    config,
    stub: serverStub(c.env, config),
  })
  return next()
})
