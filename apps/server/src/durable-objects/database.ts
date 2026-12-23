import { isStringValue } from '@socketo/core'
import type { JsonValue, WebhookEndpointConfig } from '@socketo/core'
import { DurableObject } from 'cloudflare:workers'
import type { Kysely } from 'kysely'

import { createDatabase } from '@/database/client'
import { createMigrator } from '@/database/migrations'
import type { App, AppConfig, Database } from '@/database/types'

export class DatabaseDO extends DurableObject<Env> {
  private db: Kysely<Database>

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)

    this.db = createDatabase(ctx.storage.sql)

    void ctx.blockConcurrencyWhile(async () => {
      await this.migrate()
    })
  }

  public async getAppByIdOrKey(identifier: string): Promise<App | undefined> {
    const row = await this.db
      .selectFrom('apps')
      .selectAll()
      .where((eb) =>
        eb.or([eb('id', '=', identifier), eb('key', '=', identifier)]),
      )
      .executeTakeFirst()
    return (
      row && { ...row, enable_client_events: row.enable_client_events === 1 }
    )
  }

  // An app and its enabled webhook endpoints in one call: what the Worker caches (app-config.ts).
  public async getAppConfig(
    identifier: string,
  ): Promise<AppConfig | undefined> {
    const app = await this.getAppByIdOrKey(identifier)
    if (!app) {
      return undefined
    }
    return { app, webhooks: await this.getWebhooksByAppId(app.id) }
  }

  public async getWebhooksByAppId(
    appId: string,
  ): Promise<Array<WebhookEndpointConfig>> {
    const rows = await this.db
      .selectFrom('webhook_endpoints')
      .selectAll()
      .where('app_id', '=', appId)
      .where('is_enabled', '=', 1)
      .execute()

    return rows.map((r) => {
      let events: Array<string> = []
      try {
        // SAFETY: JSON.parse returns JSON values.
        const parsed = JSON.parse(r.events) as JsonValue
        if (Array.isArray(parsed)) {
          events = parsed.filter(isStringValue)
        }
      } catch {
        events = []
      }
      return {
        id: r.id,
        url: r.url,
        events,
        isEnabled: r.is_enabled === 1,
      }
    })
  }

  async migrate() {
    const migrator = createMigrator(this.db)
    const { error, results } = await migrator.migrateToLatest()
    if (error) {
      throw error instanceof Error
        ? error
        : new Error('Migration failed', { cause: error })
    }
    return { results }
  }
}
