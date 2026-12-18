import type { FullConfig } from '@playwright/test'
import { readFile, readdir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const dist = fileURLToPath(new URL('../../apps/fluux/dist/', import.meta.url))

export async function verifyLocalDemo(baseURL: string, dist: string): Promise<number> {
  try {
    const entries = await readdir(dist, { recursive: true, withFileTypes: true })
    const files = new Set(['demo.html', 'index.html', ...entries.filter(entry => entry.isFile())
      .map(entry => relative(dist, join(entry.parentPath, entry.name))).sort()])
    const signal = AbortSignal.timeout(15_000)
    for (const file of files) {
      const built = await readFile(join(dist, file))
      const path = file === 'index.html' ? '/' : `/${file.split(sep).map(encodeURIComponent).join('/')}`
      const response = await fetch(new URL(path, baseURL), { signal, redirect: 'error' })
      if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`)
      // A missing demo or fixture can return HTTP 200 with the index document as its body.
      if (!built.equals(new Uint8Array(await response.arrayBuffer()))) {
        throw new Error(`${path} does not match the freshly built demo`)
      }
    }
    return files.size
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`build:e2e — preview verification failed at ${baseURL}: ${detail}. Stop the mismatched preview or set FLUUX_E2E_PORT to a free port.`)
  }
}

export default async function setup({ projects }: FullConfig) {
  const baseURL = projects[0]?.use.baseURL
  if (!baseURL) throw new Error('build:e2e — preview URL is missing.')
  const count = await verifyLocalDemo(baseURL, dist)
  console.log(`build:e2e — verified ${count} served build files at ${baseURL}.`)
}
