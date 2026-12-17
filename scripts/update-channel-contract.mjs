import { createHash, createPublicKey, verify } from 'node:crypto'

const NUMBER = '(0|[1-9][0-9]*)'
const TAG = new RegExp(`^v${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-(alpha|beta|rc)\\.([1-9][0-9]*))?$`)
export const PRODUCTION_RELEASE_REPOSITORY = 'processone/fluux-messenger'
export const UNSIGNED_WINDOWS_NOTICE = '**Windows installer warning:** The MSI and NSIS installers are not Authenticode-signed. Windows will show an unsigned-publisher warning. Fluux still verifies Tauri updater signatures for both installers.'
export const METADATA_BRANCH = 'desktop-update-metadata'
const RELEASE_PRODUCERS = Object.freeze({
  creator: { job: 'create-release', name: 'Create Release' },
  'macos-aarch64': { job: 'build-macos', name: 'Build macOS (aarch64)' },
  'macos-x86_64': { job: 'build-macos', name: 'Build macOS (x86_64)' },
  windows: { job: 'build-windows', name: 'Build Windows' },
  'linux-aarch64': { job: 'build-linux', name: 'Build Linux (aarch64)' },
  'linux-x86_64': { job: 'build-linux', name: 'Build Linux (x86_64)' },
  'rpm-aarch64': { job: 'build-linux-rpm', name: 'Build Linux RPM (aarch64)' },
  'rpm-x86_64': { job: 'build-linux-rpm', name: 'Build Linux RPM (x86_64)' },
  web: { job: 'build-web', name: 'Build Web Static Assets' },
  'android-arm64': { job: 'sign-android', name: 'Sign Android ARM64 release' },
})
export const PLATFORMS = {
  'darwin-aarch64': '_macOS_arm64.app.tar.gz',
  'darwin-x86_64': '_macOS_x64.app.tar.gz',
  'windows-x86_64-msi': '_Windows_x64.msi',
  'windows-x86_64-nsis': '_Windows_x64-setup.exe',
}

export function workflowRepository(value = process.env.GITHUB_REPOSITORY) {
  if (!value || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) || value.split('/').some(part => part === '.' || part === '..')) throw new Error('Expected workflow repository')
  return value
}

export function repositoryUrl(value, repository, host = 'api.github.com') {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.host !== host || url.username || url.password || !url.pathname.toLowerCase().startsWith(`/repos/${workflowRepository(repository).toLowerCase()}/`)) throw new Error('Repository destination mismatch')
  return url
}

export function releaseIdentity(tag) {
  const match = TAG.exec(tag)
  if (!match) throw new Error('Expected vX.Y.Z, -alpha.N, -beta.N or -rc.N')
  const [major, minor, patch, sequence] = [match[1], match[2], match[3], match[5] || '0'].map(Number)
  if (![major, minor, patch, sequence].every(Number.isSafeInteger)) throw new Error('Version overflow')
  const kind = match[4] || 'stable'
  if (kind === 'beta' && sequence > 31 || kind === 'rc' && sequence > 31) throw new Error('Preview slot overflow')
  const slot = kind === 'stable' ? 63 : kind === 'rc' ? sequence + 31 : kind === 'beta' ? sequence : 0
  const packagePatch = patch * 64 + slot
  if (major > 255 || minor > 255 || packagePatch > 65535) throw new Error('Windows package version overflow')
  return { version: tag.slice(1), base: `${major}.${minor}.${patch}`, kind, sequence,
    windows: kind === 'alpha' ? `${major}.${minor}.${patch}` : `${major}.${minor}.${packagePatch}`,
    order: [major, minor, patch, {alpha: 0, beta: 1, rc: 2, stable: 3}[kind], sequence] }
}

export function requiresAndroidRelease(tag, repository) {
  releaseIdentity(tag)
  return repository !== PRODUCTION_RELEASE_REPOSITORY || tag !== 'v0.19.1-beta.1'
}

export function allowsUnsignedWindowsInstallers(tag, repository) {
  return repository === PRODUCTION_RELEASE_REPOSITORY && compareVersions(releaseIdentity(tag).base, '0.21.0') < 0
}

export function assertWindowsInstallerSigning(tag, repository, signing) {
  if (signing !== 'authenticode' && signing !== 'unsigned') throw new Error('Completed Windows installer signing mode missing')
  if (signing === 'unsigned' && !allowsUnsignedWindowsInstallers(tag, repository)) {
    throw new Error('Unsigned Windows installers are not authorized')
  }
}

function isUnsignedWindowsNoticeLine(line) {
  const text = line.trimEnd()
  return text === UNSIGNED_WINDOWS_NOTICE || text === `- ${UNSIGNED_WINDOWS_NOTICE}`
}

export function hasUnsignedWindowsNoticeFooter(notes) {
  return isUnsignedWindowsNoticeLine(notes.trimEnd().split('\n').at(-1))
}

const withoutUnsignedWindowsNoticeLines = lines => lines.filter(line => !isUnsignedWindowsNoticeLine(line))

export function withoutUnsignedWindowsNotice(notes) {
  return withoutUnsignedWindowsNoticeLines(notes.split('\n')).join('\n')
}

export function unsignedWindowsReleaseNotes(notes) {
  const lines = notes.split('\n')
  const withoutWarning = withoutUnsignedWindowsNoticeLines(lines)
  if (lines.length === withoutWarning.length + 1 && hasUnsignedWindowsNoticeFooter(notes)) return notes
  const body = withoutWarning.join('\n').trimEnd()
  const newline = notes.includes('\r\n') ? '\r\n' : '\n'
  return (body ? body + newline + newline : '') + UNSIGNED_WINDOWS_NOTICE + newline
}

export function releasePublicationPayload(prerelease, makeLatest, notes) {
  return {draft:false, prerelease, make_latest:makeLatest ? 'true' : 'false', ...(notes === undefined ? {} : {body:notes})}
}

export function matchesReleasePublicationNotes(digest, prerelease, notes, {allowBodyless = true} = {}) {
  const matches = (makeLatest, body) => createHash('sha256')
    .update(JSON.stringify(releasePublicationPayload(prerelease, makeLatest, body))).digest('hex') === digest
  // GitHub does not expose the original make_latest choice after publication.
  return (prerelease ? [false] : [false, true]).some(makeLatest =>
    (typeof notes === 'string' && matches(makeLatest, notes)) || (allowBodyless && matches(makeLatest, undefined)))
}

export function releaseProducers(tag, repository) {
  if (requiresAndroidRelease(tag, repository)) return RELEASE_PRODUCERS
  const { 'android-arm64': _android, ...desktop } = RELEASE_PRODUCERS
  return desktop
}

export function releaseAssets(producer, tag, repository) {
  const { version, base, windows } = releaseIdentity(tag)
  const pair = (name, finalName = name) => ({ name, finalName })
  if (producer === 'creator') return [pair(`fluux-messenger-${version}-source.tar.gz`, `Fluux-Messenger_${version}_source.tar.gz`)]
  if (producer === 'android-arm64') return requiresAndroidRelease(tag, repository) ? [pair(`Fluux-Messenger_${version}_Android_arm64.apk`)] : []
  if (producer === 'publisher') return [pair('SHA512SUMS'), ...(releaseIdentity(tag).kind === 'stable' ? [pair('latest.json')] : [])]
  if (producer === 'windows') return ['x64-setup.exe', 'x64-setup.exe.sig', 'x64_en-US.msi', 'x64_en-US.msi.sig'].map(suffix =>
    pair(`Fluux.Messenger_${windows}_${suffix}`, `Fluux-Messenger_${version}_Windows_${suffix.replace('_en-US', '')}`))
  for (const [arch, suffix] of [['aarch64', 'arm64'], ['x86_64', 'x64']]) {
    if (producer === `macos-${arch}`) return ['dmg', 'app.tar.gz', 'app.tar.gz.sig'].map(extension =>
      pair(`Fluux.Messenger_${base}_${arch === 'aarch64' ? 'aarch64' : 'x64'}.${extension}`, `Fluux-Messenger_${version}_macOS_${suffix}.${extension}`))
    if (producer === `linux-${arch}`) return ['tar.gz', 'deb', 'flatpak'].map(extension =>
      pair(version !== base && extension !== 'deb' ? `fluux-messenger-${version}-linux-${arch}.` + extension : `Fluux-Messenger_${version}_Linux_${suffix}.${extension}`))
    if (producer === `rpm-${arch}`) return [pair(`Fluux-Messenger_${version}_Linux_${suffix}.rpm`)]
  }
  if (producer === 'web') return [pair(`fluux-messenger-${version}-web.zip`)]
  throw new Error('Unknown release producer')
}

export function compareVersions(a, b) {
  const left = releaseIdentity(`v${a}`).order
  const right = releaseIdentity(`v${b}`).order
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1
  return 0
}

// Accept both minisign algorithms used by Tauri; the authenticated comment binds the full release version.
export function verifyUpdaterSignature(bytes, text, publicKey, expectedVersion) {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text.trim())) throw new Error('Expected Base64 updater signature')
  const decoded = Buffer.from(text.trim(), 'base64').toString('utf8')
  const lines = decoded.trim().split(/\r?\n/)
  const packet = Buffer.from(lines[1] || '', 'base64')
  const keyLines = Buffer.from(publicKey, 'base64').toString('utf8').trim().split(/\r?\n/)
  const key = Buffer.from(keyLines.at(-1), 'base64')
  if (packet.length !== 74 || key.length !== 42 || !['ED', 'Ed'].includes(packet.subarray(0, 2).toString())
      || !packet.subarray(2, 10).equals(key.subarray(2, 10))) throw new Error('Mismatched updater signature')
  const ed25519 = createPublicKey({key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.subarray(10)]), format:'der', type:'spki'})
  const signature = packet.subarray(10)
  // Minisign ED uses BLAKE2b-512, not Ed25519ph's SHA-512.
  const message = packet.subarray(0, 2).toString() === 'ED' ? createHash('blake2b512').update(bytes).digest() : bytes
  if (!verify(null, message, ed25519, signature)) throw new Error('Invalid updater signature')
  const comment = lines[2]?.replace(/^trusted comment: /, '')
  if (!comment || !verify(null, Buffer.concat([signature, Buffer.from(comment)]), ed25519, Buffer.from(lines[3] || '', 'base64'))) throw new Error('Invalid signature comment')
  if (expectedVersion && !comment.split('\t').includes(`version:${expectedVersion}`)) throw new Error('Signed version mismatch')
}

export async function completeManifest(tag, release, readAsset, publicKey, repository = workflowRepository()) {
  const identity = releaseIdentity(tag)
  if (release.tag_name !== tag) throw new Error('Release tag mismatch')
  const platforms = {}
  for (const [platform, suffix] of Object.entries(PLATFORMS)) {
    const name = `Fluux-Messenger_${identity.version}${suffix}`
    const asset = release.assets.find(a => a.name === name)
    const sig = release.assets.find(a => a.name === `${name}.sig`)
    if (!asset || !sig || asset.size <= 0 || sig.size <= 0) throw new Error(`Incomplete updater pair: ${name}`)
    const signature = (await readAsset(sig)).toString().trim()
    verifyUpdaterSignature(await readAsset(asset), signature, publicKey, identity.version)
    platforms[platform] = {signature, url: `https://github.com/${workflowRepository(repository)}/releases/download/${tag}/${name}`}
  }
  platforms['windows-x86_64'] = platforms['windows-x86_64-msi']
  return {version: identity.version, notes: release.body || '', pub_date: release.created_at, platforms}
}

export function advanceMetadata(current, manifest, bridgeVersion, {betaFirst = false} = {}) {
  const candidate = releaseIdentity(`v${manifest.version}`)
  if (candidate.kind === 'alpha') return current
  const next = structuredClone(current)
  next.packages ||= {}
  const collision = next.packages[candidate.windows]
  if (collision && collision !== candidate.version) throw new Error('Windows package version already assigned')
  next.packages[candidate.windows] = candidate.version
  // Recording a Stable bridge is explicit; merely merging the implementation activates nothing.
  if (bridgeVersion && candidate.version === bridgeVersion && candidate.kind === 'stable') next.bridge = bridgeVersion
  if (!next.bridge && !betaFirst) return next
  if (!next.watermark || compareVersions(candidate.version, next.watermark) > 0) {
    next.watermark = candidate.version
    if (!next.paused) next.beta = manifest
  } else if (candidate.version === next.watermark && next.beta && JSON.stringify(next.beta) !== JSON.stringify(manifest)) {
    throw new Error('Repeated publication changed the verified candidate')
  }
  return next
}
