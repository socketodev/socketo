import cloudflare from '@cloudflare/oxlint-config'
import { defineConfig } from 'oxlint'

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns,
  rules: {
    // Casts are allowed where the type system cannot follow, with a SAFETY comment that says why.
    'typescript/no-unsafe-type-assertion': 'off',
  },
  overrides: [
    {
      // They log to the terminal and to the Worker's logs.
      files: ['**/packages/cli/**', '**/apps/server/**'],
      rules: { 'no-console': 'off' },
    },
  ],
})
