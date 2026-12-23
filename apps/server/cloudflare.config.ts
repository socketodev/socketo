import { bindings, defineConfig, exports } from 'cf/config'

// oxlint-disable-next-line import/no-namespace -- cf takes the entrypoint as a namespace
import * as entrypoint from './src/index' with { type: 'cf-worker' }

// The Worker and its two Durable Objects (src/index.ts exports them). The DOs are reached through
// `exports` from cloudflare:workers, not bindings.
export default defineConfig({
  worker: {
    name: 'socketo-server',
    compatibilityDate: '2026-05-02',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint,
    observability: {
      logs: { enabled: true, invocationLogs: true },
    },
    env: {
      // App configs cached in front of DatabaseDO (src/app-config.ts); created on deploy.
      CONFIG_CACHE: bindings.kv({}),
      // Guards POST /migrate: `cf workers secrets update ADMIN_API_TOKEN`, locally .dev.vars.
      ADMIN_API_TOKEN: bindings.secret(),
    },
    exports: {
      DatabaseDO: exports.durableObject({ storage: 'sqlite' }),
      ServerDO: exports.durableObject({ storage: 'sqlite' }),
    },
  },
})
