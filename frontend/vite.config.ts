import { createReadStream, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')

/**
 * Serves the read-only scoring artifacts that live at the repository root
 * (`output.csv`, and the request budgets used for the budget identity check).
 * Dev: streamed from disk on every request, so a rerun of the agent shows up
 * on refresh. Build: emitted next to index.html so `npm run preview` works.
 */
const ARTIFACTS: ReadonlyArray<{ url: string; file: string }> = [
  { url: '/data/output.csv', file: path.join(repoRoot, 'output.csv') },
  { url: '/data/marketing_requests.csv', file: path.join(repoRoot, 'dataset', 'marketing_requests.csv') },
]

function repoArtifacts(): Plugin {
  return {
    name: 'ledgerline-repo-artifacts',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? '').split('?')[0]
        const match = ARTIFACTS.find((a) => a.url === url)
        if (!match) return next()
        if (!existsSync(match.file)) {
          res.statusCode = 404
          res.setHeader('content-type', 'text/plain; charset=utf-8')
          res.end(`missing ${path.relative(repoRoot, match.file)}`)
          return
        }
        res.setHeader('content-type', 'text/csv; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        createReadStream(match.file).pipe(res)
      })
    },
    generateBundle() {
      for (const a of ARTIFACTS) {
        if (!existsSync(a.file)) continue
        this.emitFile({
          type: 'asset',
          // Keep the same path the dev middleware serves, e.g. /data/output.csv.
          fileName: a.url.replace(/^\//, ''),
          source: readFileSync(a.file),
        })
      }
    },
  }
}

export default defineConfig({
  plugins: [react(), repoArtifacts()],
  server: {
    fs: { allow: [repoRoot] },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
