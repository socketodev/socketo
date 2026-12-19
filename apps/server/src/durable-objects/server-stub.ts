import type { AppConfig } from '@/database/types'

// The app's ServerDO: one per app key, started near its location hint.
export function serverStub(env: Env, config: AppConfig) {
  return env.ServerDO.get(env.ServerDO.idFromName(config.app.key), {
    locationHint: config.app.location_hint ?? undefined,
  })
}
