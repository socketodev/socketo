import type { WebhookEndpointConfig } from '@socketo/core'
import type { Insertable, Selectable, Updateable } from 'kysely'

// DurableObjectLocationHint is the global of worker-configuration.d.ts (wrangler types), the one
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
  enable_client_events: boolean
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

export type App = Selectable<AppsTable>
// What a ServerDO runs an app with: the Worker reads it (cached, app-config.ts) and passes it on.
export type AppConfig = { app: App; webhooks: WebhookEndpointConfig[] }
export type CreateApp = Insertable<AppsTable>
export type UpdateApp = Updateable<AppsTable>
