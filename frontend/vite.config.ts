import { createReadStream, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { parseOutputCsv } from './src/lib/plans'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')
const outputCsv = path.join(repoRoot, 'output.csv')
const plansApiUrl = '/api/plans.json'

/**
 * Serves the read-only scoring artifacts at the repository root and derives
 * the JSON plans API from output.csv. Dev requests read current files; builds
 * emit static copies so `npm run preview` works without the repository.
 */
const ARTIFACTS: ReadonlyArray<{ url: string; file: string }> = [
  { url: '/data/output.csv', file: outputCsv },
  { url: '/data/marketing_requests.csv', file: path.join(repoRoot, 'dataset', 'marketing_requests.csv') },
]

function plansApiJson(csv: string): string {
  const dataset = parseOutputCsv(csv, '/data/output.csv')
  return JSON.stringify({
    source: dataset.source,
    count: dataset.plans.length,
    plans: dataset.plans,
    warnings: dataset.warnings,
  })
}

function repoArtifacts(): Plugin {
  return {
    name: 'ledgerline-repo-artifacts',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? '').split('?')[0]
        if (url === plansApiUrl) {
          if (req.method !== 'GET') {
            res.statusCode = 405
            res.setHeader('allow', 'GET')
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ error: 'This endpoint only supports GET.' }))
            return
          }
          if (!existsSync(outputCsv)) {
            res.statusCode = 404
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ error: 'output.csv is missing from the repository root.' }))
            return
          }
          try {
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(plansApiJson(readFileSync(outputCsv, 'utf8')))
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Unknown output.csv parsing error.'
            res.statusCode = 500
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ error: message }))
          }
          return
        }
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
      if (existsSync(outputCsv)) {
        this.emitFile({
          type: 'asset',
          fileName: plansApiUrl.replace(/^\//, ''),
          source: plansApiJson(readFileSync(outputCsv, 'utf8')),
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
