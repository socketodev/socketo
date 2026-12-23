import { exports } from 'cloudflare:workers'

import type { AppConfig } from '@/database/types'

// Apps and their webhooks, so a REST call or a connection does not go through the single
// DatabaseDO: in Workers KV (CONFIG_CACHE) for 60 s, its edge copy for 30 s more, then DatabaseDO.
// A change in the database (a rotated secret, a deleted app, a new webhook endpoint) takes effect
// within 90 s: here, and in the app's ServerDO, which gets the config from here with every
// connection and REST call, and reads it here again for its open sockets once a minute (another
// minute at most). An unknown app is not cached, so a new app works at once.
const KV_TTL_S = 60 // KV's minimum
const EDGE_TTL_S = 30 // KV's minimum

export async function getAppConfig(
  env: Env,
  identifier: string,
): Promise<AppConfig | undefined> {
  const key = `app:${identifier}`
  const cached = await env.CONFIG_CACHE.get<AppConfig>(key, {
    type: 'json',
    cacheTtl: EDGE_TTL_S,
  })
  if (cached) {
    return cached
  }

  const database = exports.DatabaseDO.get(
    exports.DatabaseDO.idFromName('default'),
  )
  const config = await database.getAppConfig(identifier)
  if (config) {
    await env.CONFIG_CACHE.put(key, JSON.stringify(config), {
      expirationTtl: KV_TTL_S,
    })
  }
  return config
}
