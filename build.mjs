import { build } from 'esbuild'
import { copyFile } from 'node:fs/promises'

await build({
  entryPoints: ['index.mjs'], platform: 'node', format: 'esm', target: 'node24',
  bundle: true, external: ['@deepseek-ai/*','zod'], outfile: 'dist/index.js',
})
await copyFile('client.mjs', 'dist/client.js')
