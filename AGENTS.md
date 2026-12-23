# Agent Instructions

## Repository

- This is a Bun/Turborepo workspace with the deployable package `@socketo/server`, the reusable `@socketo/core` package, and the Node `@socketo/cli` package. Cloudflare application code is under `apps/server/`.
- The Worker entrypoint is `apps/server/src/index.ts`; it exports the `DatabaseDO` and `ServerDO` Durable Object classes and the Hono fetch handler.
- `ServerDO` owns WebSocket lifecycle, subscriptions, presence, and broadcasting per app; `DatabaseDO` is the `default` singleton that stores app credentials/configuration in SQLite.
- The public API is mounted at `/app/:key` for WebSockets and `/apps/:key/*` for authenticated REST operations; protocol version `7` is required for WebSocket upgrades.

## Commands

- Install with `bun install`; this repository is pinned to Bun `1.3.12` and requires Node `>=20`.
- Run all workspace development tasks with `bun run dev`; run only the Worker with `bun run --filter=@socketo/server dev`.
- Build everything with `bun run build`; build only the Worker with `bun run --filter=@socketo/server build`.
- Build the shared core with `bun run --filter=@socketo/core build` and the CLI with `bun run --filter=@socketo/cli build`.
- Start the local CLI with `bun run --filter=@socketo/cli start`; it is a standalone Node `ws` adapter over `@socketo/core`.
- Deploy only through `bun run --filter=@socketo/server deploy`; this runs `vite build` before `cf deploy --prebuilt`.
- The Worker's config is `apps/server/cloudflare.config.ts` (Cloudflare's `cf`, Vite plugin 2; no Wrangler config). Its types are generated into `apps/server/.cloudflare/types` (gitignored) by `bun run --filter=@socketo/server cf-typegen`, which `typecheck` runs first. The Durable Objects are reached through `exports` from `cloudflare:workers`, not bindings.
- Run `bun run lint` (Oxlint with `@cloudflare/oxlint-config`, `oxlint.config.ts`) and `bun run format` (oxfmt, `.oxfmtrc.json`: 2 spaces, single quotes, no semicolons, sorted imports); `bun run --filter=@socketo/server typecheck` is the focused typecheck.

## Local Worker Setup

- Start the Worker before initializing local data: `bun run --filter=@socketo/server dev`.
- Run `curl -X POST -H "Authorization: Bearer <ADMIN_API_TOKEN>" http://localhost:8787/migrate` after setting `ADMIN_API_TOKEN` in `apps/server/.dev.vars`; deployed Workers require the `ADMIN_API_TOKEN` secret.
- Add an app row through Local Explorer at `http://localhost:8787/cdn-cgi/local/explorer/do/DatabaseDO/default?table=apps`; the required fields and defaults are documented in `README.md`.
- Database schema migrations are defined in `apps/server/src/database/migrations.ts` and executed by `DatabaseDO`; the Durable Object classes are declared as `exports` in `apps/server/cloudflare.config.ts`.

## Change Constraints

- Preserve the Durable Object class names (`exports` in `apps/server/cloudflare.config.ts`); renaming or removing one affects deployed object state.
- Socket IDs generated across all WebSocket connections follow the official Pusher Channels standard `<int>.<int>` (`generateSocketId()` from `@socketo/core`).
- REST authentication requires the Pusher auth query parameters (`auth_version=1.0`, `auth_timestamp` within ±600s) and, for POST/PUT/PATCH requests, a matching `body_md5`; see `apps/server/src/api/middlewares/auth-middleware.ts`.
- The Worker reads an app and its `webhook_endpoints` from `DatabaseDO` through Workers KV `CONFIG_CACHE` (`src/app-config.ts`: 60 s, its edge copy 30 s more) and passes them to the app's `ServerDO` with every connection and REST call; `ServerDO` keeps the last one in its own `config` table for a wake from hibernation and never reads `DatabaseDO` directly; while only socket messages come, it reads the config again through the same cache once a minute (a deleted app's sockets then close with `4001`). A change in `DatabaseDO` (a rotated secret, a new webhook) takes effect within 90 s at the app's next connection or REST call, within about 150 s for connected sockets.
- Keep Worker/runtime-specific code out of reusable protocol logic. `@socketo/core` owns protocol state, socket ID generation, and validation; the Durable Object and CLI packages provide their respective WebSocket adapters.
- Do not edit `apps/server/.cloudflare/types`; regenerate it with `cf-typegen`.
