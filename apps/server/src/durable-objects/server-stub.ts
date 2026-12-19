import { exports } from 'cloudflare:workers'

import type { AppConfig } from '@/database/types'

// The app's ServerDO: one per app key, started near its location hint.
export function serverStub(config: AppConfig) {
  return exports.ServerDO.get(exports.ServerDO.idFromName(config.app.key), {
    locationHint: config.app.location_hint ?? undefined,
  })
}
