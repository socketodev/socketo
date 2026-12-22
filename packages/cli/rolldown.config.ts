import { defineConfig } from 'rolldown'

export default defineConfig({
  input: 'src/index.ts',
  output: {
    dir: 'dist',
    format: 'esm',
    minify: true,
    cleanDir: true,
  },
  platform: 'node',
  // The dependencies are installed with their licenses; only @socketo/core is bundled.
  external: ['ws', '@hono/node-server', /^hono(\/|$)/],
})
