import type { WebhookEndpointConfig } from '@socketo/core'
import type { Selectable } from 'kysely'

// DurableObjectLocationHint is the global of .cloudflare/types (cf workers types), the one
// the DO namespace's get() takes; the package's copy can name newer regions.

export interface Database {
  apps: AppsTable
  webhook_endpoints: WebhookEndpointsTable
}

export interface AppsTable {
  id: string
  key: string
  secret: string
  max_connections: number
  // 0 or 1 in SQLite; App has it as a boolean.
  enable_client_events: number
  location_hint: DurableObjectLocationHint | null
}

export interface WebhookEndpointsTable {
  id: string
  app_id: string
  url: string
  events: string
  is_enabled: number
  created_at?: string
}

export type App = Omit<Selectable<AppsTable>, 'enable_client_events'> & {
  enable_client_events: boolean
}
// What a ServerDO runs an app with: the Worker reads it (cached, app-config.ts) and passes it on.
export type AppConfig = { app: App; webhooks: Array<WebhookEndpointConfig> }
