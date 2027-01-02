import { build } from 'esbuild'
import { copyFile } from 'node:fs/promises'

await build({
  entryPoints: ['index.mjs'], platform: 'node', format: 'esm', target: 'node24',
  bundle: true, external: ['@deepseek-ai/*','zod'], outfile: 'dist/index.js',
})
await build({
  entryPoints: ['client.mjs'], platform: 'browser', format: 'cjs', target: 'es2022', bundle: true,
  external: ['react', 'react-dom'], outfile: 'dist/client.js',
  banner: { js: `window.__ModuleLoader__.load({ id: 'dsh-bundle-copilot-acp', factory(require) { const module = {exports:{}};` },
  footer: { js: `return module.exports.default(require) } })` },
})
await copyFile('node_modules/dsh-provider-ui/LICENSE', 'dist/dsh-provider-ui.LICENSE')
