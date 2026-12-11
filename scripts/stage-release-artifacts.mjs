import { copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkedReleaseSource } from './release-production.mjs'
import { releaseAssets, workflowRepository } from './update-channel-contract.mjs'

export const RELEASE_PRODUCERS = Object.freeze({
  creator: { job: 'create-release', name: 'Create Release' },
  'macos-aarch64': { job: 'build-macos', name: 'Build macOS (aarch64)' },
  'macos-x86_64': { job: 'build-macos', name: 'Build macOS (x86_64)' },
  windows: { job: 'build-windows', name: 'Build Windows' },
  'linux-aarch64': { job: 'build-linux', name: 'Build Linux (aarch64)' },
  'linux-x86_64': { job: 'build-linux', name: 'Build Linux (x86_64)' },
  'rpm-aarch64': { job: 'build-linux-rpm', name: 'Build Linux RPM (aarch64)' },
  'rpm-x86_64': { job: 'build-linux-rpm', name: 'Build Linux RPM (x86_64)' },
  web: { job: 'build-web', name: 'Build Web Static Assets' },
})

function format(name) {
  for (const extension of ['app.tar.gz.sig', 'app.tar.gz', 'exe.sig', 'msi.sig', 'tar.gz', 'dmg', 'exe', 'msi', 'deb', 'flatpak', 'rpm', 'zip']) {
    if (name.endsWith(`.${extension}`)) return extension
  }
  throw new Error('Unsupported release artifact format')
}

export function stageReleaseArtifacts(producer, paths, env = process.env) {
  if (!RELEASE_PRODUCERS[producer] || env.GITHUB_JOB !== RELEASE_PRODUCERS[producer].job) throw new Error('Release producer/job mismatch')
  const expected = releaseAssets(producer, env.RELEASE_TAG)
  if (paths.length !== expected.length) throw new Error('Release producer artifact count mismatch')
  const root = resolve('.')
  const files = []
  for (const asset of expected) {
    const matching = paths.filter(path => format(basename(path)) === format(asset.name))
    if (matching.length !== 1) throw new Error('Release artifact format missing or ambiguous')
    const source = resolve(matching[0])
    if (!realpathSync(source).startsWith(root + sep) || !lstatSync(source).isFile()) throw new Error('Release artifact must be a regular workspace file')
    const bytes = readFileSync(source)
    if (!bytes.length || bytes.length > 2_147_483_648) throw new Error('Release artifact size invalid')
    files.push({ name: asset.name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), source })
  }
  const manifest = { schema: 1, repository: workflowRepository(env.GITHUB_REPOSITORY), repositoryId: Number(env.GITHUB_REPOSITORY_ID),
    tag: env.RELEASE_TAG, source: checkedReleaseSource(env), producer, job: env.GITHUB_JOB,
    runId: env.GITHUB_RUN_ID, runAttempt: Number(env.GITHUB_RUN_ATTEMPT), workflowRef: env.GITHUB_WORKFLOW_REF,
    workflowSha: env.GITHUB_WORKFLOW_SHA, files: files.map(({ source, ...file }) => file) }
  if (!Number.isSafeInteger(manifest.repositoryId) || manifest.repositoryId < 1 || !/^[1-9][0-9]*$/.test(manifest.runId || '')
      || !Number.isSafeInteger(manifest.runAttempt) || manifest.runAttempt < 1
      || !/^[a-f0-9]{40}$/.test(manifest.workflowSha || '')
      || !manifest.workflowRef?.startsWith(`${manifest.repository}/.github/workflows/release.yml@refs/`)) throw new Error('Release staging context invalid')
  const staging = join(root, 'release-stage')
  mkdirSync(staging, { recursive: true })
  if (!lstatSync(staging).isDirectory() || lstatSync(staging).isSymbolicLink()) throw new Error('Release stage root invalid')
  const destination = join(staging, producer)
  mkdirSync(destination)
  mkdirSync(join(destination, 'files'))
  for (const file of files) copyFileSync(file.source, join(destination, 'files', file.name))
  writeFileSync(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { stageReleaseArtifacts(process.argv[2], process.argv.slice(3)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
