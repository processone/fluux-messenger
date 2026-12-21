#!/usr/bin/env node
import { releaseIdentity } from './update-channel-contract.mjs'

/**
 * Release preparation script for Fluux Messenger
 *
 * Usage:
 *   npm run release:prepare 0.9.0
 *   npm run release:prepare 0.9.0 --tag   # Also creates git tag
 *
 * This script:
 * 1. Updates version in all package.json files
 * 2. Updates version in tauri.conf.json and Cargo.toml
 * 3. Generates CHANGELOG.md from changelog.ts (authoritative source)
 * 4. Optionally creates a git tag
 */

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { execSync, spawnSync } from 'child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

// Files containing version numbers
const VERSION_FILES = [
  'package.json',
  'apps/fluux/package.json',
  'packages/fluux-sdk/package.json',
]

const TAURI_CONF = 'apps/fluux/src-tauri/tauri.conf.json'
const TAURI_CARGO = 'apps/fluux/src-tauri/Cargo.toml'
const CHANGELOG_TS = 'apps/fluux/src/data/changelog.ts'
const CHANGELOG_MD = 'CHANGELOG.md'
const RELEASE_NOTES = 'RELEASE_NOTES.md'
const REPO_URL = 'https://github.com/processone/fluux-messenger'

// Parse arguments
const args = process.argv.slice(2)
const version = args.find(a => !a.startsWith('--'))
const shouldTag = args.includes('--tag')

if (!version) {
  console.error('Usage: npm run release:prepare <version> [--tag]')
  console.error('Example: npm run release:prepare 0.9.0')
  console.error('         npm run release:prepare 0.9.0 --tag')
  process.exit(1)
}

// Validate version format
if (!/^\d+\.\d+\.\d+(-(alpha|beta|rc)\.[1-9]\d*)?$/.test(version)) {
  console.error(`Invalid version format: ${version}`)
  console.error('Expected format: X.Y.Z or X.Y.Z-suffix')
  process.exit(1)
}

// Base version without prerelease suffix (e.g. 0.14.0-beta.1 → 0.14.0).
// Native marketing versions stay numeric; desktop-release.json retains preview identity.
const { base: baseVersion } = releaseIdentity(`v${version}`)

console.log(`\nPreparing release v${version}${baseVersion !== version ? ` (base version: ${baseVersion})` : ''}\n`)

// Parse changelog.ts up front — it is the single source of truth for the
// release date and per-section items that the packaging metadata (debian,
// flatpak, doap) and CHANGELOG.md / RELEASE_NOTES.md all derive from. Parsing
// here (rather than only at the CHANGELOG.md step) lets the packaging steps
// reuse the same entry instead of carrying stale dates/items.
const changelogEntries = parseChangelogTs(
  fs.readFileSync(path.join(ROOT, CHANGELOG_TS), 'utf-8'),
)
const currentChangelogEntry = changelogEntries.find((e) => e.version === baseVersion)
if (currentChangelogEntry?.date === 'Unreleased') {
  console.error(`Cannot prepare v${version}: set the real release date (YYYY-MM-DD) by hand for v${baseVersion} in ${CHANGELOG_TS}; its date is still Unreleased.`)
  process.exit(1)
}

// Canonical release date (already trimmed by the parser); fall back to today
// only when the entry hasn't been added to changelog.ts yet.
const releaseDate = currentChangelogEntry?.date || new Date().toISOString().split('T')[0]

fs.writeFileSync(path.join(ROOT, 'apps/fluux/desktop-release.json'), JSON.stringify({ version }, null, 2) + '\n')

// 1. Update version in package.json files
console.log('Updating package.json files...')
for (const file of VERSION_FILES) {
  const filePath = path.join(ROOT, file)
  const pkg = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  const oldVersion = pkg.version
  pkg.version = baseVersion
  fs.writeFileSync(filePath, JSON.stringify(pkg, null, 2) + '\n')
  console.log(`  ${file}: ${oldVersion} -> ${baseVersion}`)
}

// 1b. Regenerate package-lock.json so workspace versions match package.json
// (--package-lock-only avoids reinstalling node_modules; it only re-syncs the lock)
console.log('\nRegenerating package-lock.json...')
try {
  execSync('npm install --package-lock-only', { cwd: ROOT, stdio: 'inherit' })
  console.log('  package-lock.json synced to ' + baseVersion)
} catch (e) {
  console.error('  Warning: npm install --package-lock-only failed — package-lock.json may be out of date')
}

// 2. Update SDK_VERSION constant
console.log('\nUpdating SDK version constant...')
const SDK_VERSION_FILE = 'packages/fluux-sdk/src/version.ts'
const versionTsPath = path.join(ROOT, SDK_VERSION_FILE)
const versionTsContent = fs.readFileSync(versionTsPath, 'utf-8')
const oldSdkVersion = versionTsContent.match(/SDK_VERSION = '([^']+)'/)?.[1] || 'unknown'
const updatedVersionTs = versionTsContent.replace(
  /export const SDK_VERSION = '.*'/,
  `export const SDK_VERSION = '${baseVersion}'`
)
fs.writeFileSync(versionTsPath, updatedVersionTs)
console.log(`  ${SDK_VERSION_FILE}: ${oldSdkVersion} -> ${baseVersion}`)

// 3. Update tauri.conf.json
console.log('\nUpdating tauri.conf.json...')
const tauriPath = path.join(ROOT, TAURI_CONF)
const tauriConf = JSON.parse(fs.readFileSync(tauriPath, 'utf-8'))
const oldTauriVersion = tauriConf.version
tauriConf.version = baseVersion

// Ensure updater artifacts are always enabled (Tauri dev/build may reset this to false)
if (tauriConf.bundle && tauriConf.bundle.createUpdaterArtifacts !== true) {
  tauriConf.bundle.createUpdaterArtifacts = true
  console.log('  createUpdaterArtifacts: false -> true (fixed)')
}

// Update bundleVersion with semver (macOS CFBundleVersion needs an orderable value)
const oldBundleVersion = tauriConf.bundle.macOS.bundleVersion
tauriConf.bundle.macOS.bundleVersion = baseVersion
console.log(`  version: ${oldTauriVersion} -> ${baseVersion}`)
console.log(`  bundleVersion: ${oldBundleVersion} -> ${baseVersion}`)
fs.writeFileSync(tauriPath, JSON.stringify(tauriConf, null, 2) + '\n')

// 4. Update Cargo.toml version
console.log('\nUpdating Cargo.toml...')
const cargoPath = path.join(ROOT, TAURI_CARGO)
let cargoContent = fs.readFileSync(cargoPath, 'utf-8')
const cargoVersionMatch = cargoContent.match(/^version\s*=\s*"([^"]+)"/m)
const oldCargoVersion = cargoVersionMatch ? cargoVersionMatch[1] : 'unknown'
cargoContent = cargoContent.replace(/^version\s*=\s*"[^"]+"/m, `version = "${baseVersion}"`)
fs.writeFileSync(cargoPath, cargoContent)
console.log(`  version: ${oldCargoVersion} -> ${baseVersion}`)

// 4b. Regenerate Cargo.lock and Tauri schemas
console.log('\nRegenerating Cargo.lock and Tauri schemas...')
try {
  execSync('cargo check', { cwd: path.join(ROOT, 'apps/fluux/src-tauri'), stdio: 'inherit' })
  console.log('  Cargo.lock and gen/schemas/ updated')
} catch (e) {
  console.error('  Warning: cargo check failed — Cargo.lock and schemas may be out of date')
}

// 4c. Update the generated iOS project, when this checkout has one. `tauri ios build` sets the
// marketing version in the app's Info.plist only; the extensions keep the one rendered by
// `tauri ios init`, and App Store Connect warns on the mismatch (90473).
const IOS_PROJECT_DIR = 'apps/fluux/src-tauri/gen/apple'
const iosProjectDir = path.join(ROOT, IOS_PROJECT_DIR)
if (fs.existsSync(iosProjectDir)) {
  console.log('\nUpdating the generated iOS project...')
  const iosFiles = [
    ['project.yml', /^(\s*CFBundleShortVersionString:\s*).*$/gm, `$1${baseVersion}`],
    ...fs.readdirSync(iosProjectDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(iosProjectDir, entry.name, 'Info.plist')))
      .map((entry) => [
        path.join(entry.name, 'Info.plist'),
        /(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]*(<\/string>)/g,
        `$1${baseVersion}$2`,
      ]),
  ]
  for (const [file, pattern, replacement] of iosFiles) {
    const filePath = path.join(iosProjectDir, file)
    if (!fs.existsSync(filePath)) continue
    fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf-8').replace(pattern, replacement))
    console.log(`  ${IOS_PROJECT_DIR}/${file}: ${baseVersion}`)
  }
}

// 5. Update packaging version numbers
console.log('\nUpdating packaging files...')

// Debian changelog — regenerate the top stanza from changelog.ts so the items
// and date track the release instead of staying frozen at an older version.
// Older stanzas (below the first ` -- maintainer` signature line) are preserved.
const debChangelog = path.join(ROOT, 'packaging/debian/changelog')
if (fs.existsSync(debChangelog)) {
  const debContent = fs.readFileSync(debChangelog, 'utf-8')
  const items = (currentChangelogEntry?.sections || []).flatMap((s) => s.items)
  const body = items.length > 0
    ? items.map((item) => `  * ${item}`).join('\n')
    : `  * See release notes for v${baseVersion}`
  // Debian wants an RFC 5322 date with offset (e.g. "Sun, 15 Jun 2026 ...").
  const debDate = new Date(`${releaseDate}T12:00:00Z`).toUTCString().replace('GMT', '+0000')
  const topStanza =
    `fluux-messenger (${baseVersion}-1) unstable; urgency=medium\n\n` +
    `${body}\n\n` +
    ` -- ProcessOne <contact@process-one.net>  ${debDate}\n`
  // Replace everything up to and including the first signature line; keep the rest.
  const sigEnd = debContent.search(/^ -- .*\n/m)
  let rest = ''
  if (sigEnd !== -1) {
    const afterSig = debContent.indexOf('\n', sigEnd) + 1
    rest = debContent.slice(afterSig)
  }
  fs.writeFileSync(debChangelog, topStanza + rest)
  console.log(`  debian/changelog: ${baseVersion}-1 (${items.length} items, ${debDate})`)
}

// RPM spec — update Version field
const rpmSpec = path.join(ROOT, 'packaging/rpm/fluux-messenger.spec')
if (fs.existsSync(rpmSpec)) {
  let rpmContent = fs.readFileSync(rpmSpec, 'utf-8')
  rpmContent = rpmContent.replace(/^Version:\s*.*/m, `Version:        ${baseVersion}`)
  rpmContent = rpmContent.replace(/^Release:\s*.*/m, `Release:        1%{?dist}`)
  fs.writeFileSync(rpmSpec, rpmContent)
  console.log(`  rpm/fluux-messenger.spec: ${baseVersion}`)
}

// AUR PKGBUILD and .SRCINFO — update pkgver
const aurPkgbuild = path.join(ROOT, 'packaging/aur/PKGBUILD')
if (fs.existsSync(aurPkgbuild)) {
  let pkgbuild = fs.readFileSync(aurPkgbuild, 'utf-8')
  pkgbuild = pkgbuild.replace(/^pkgver=.*/m, `pkgver=${baseVersion}`)
  fs.writeFileSync(aurPkgbuild, pkgbuild)
  console.log(`  aur/PKGBUILD: ${baseVersion}`)
}

const aurSrcinfo = path.join(ROOT, 'packaging/aur/.SRCINFO')
if (fs.existsSync(aurSrcinfo)) {
  let srcinfo = fs.readFileSync(aurSrcinfo, 'utf-8')
  srcinfo = srcinfo.replace(/pkgver = .*/g, `pkgver = ${baseVersion}`)
  // Rebuild the source lines from scratch to mirror the PKGBUILD template
  // exactly. Patching the old value by regex is fragile: it breaks on
  // prerelease suffixes (e.g. "0.14.0-beta.2" contains letters) and on any
  // URL-format drift between .SRCINFO and PKGBUILD.
  const srcLine = (arch, urlArch) =>
    `\tsource_${arch} = fluux-messenger-bin-${baseVersion}-${arch}.tar.gz` +
    `::https://github.com/processone/fluux-messenger/releases/download/` +
    `v${baseVersion}/Fluux-Messenger_${baseVersion}_Linux_${urlArch}.tar.gz`
  srcinfo = srcinfo.replace(/^\tsource_x86_64 = .*/m, srcLine('x86_64', 'x64'))
  srcinfo = srcinfo.replace(/^\tsource_aarch64 = .*/m, srcLine('aarch64', 'arm64'))
  fs.writeFileSync(aurSrcinfo, srcinfo)
  console.log(`  aur/.SRCINFO: ${baseVersion}`)
}

// Flatpak metainfo — add a new release entry, or correct the date of an
// existing one, using the canonical changelog.ts date (not "today", which
// drifts when the release is tagged on a different day than it is dated).
const flatpakMetainfo = path.join(ROOT, 'packaging/flatpak/net.process_one.fluux.metainfo.xml')
if (fs.existsSync(flatpakMetainfo)) {
  let metainfo = fs.readFileSync(flatpakMetainfo, 'utf-8')
  const escaped = baseVersion.replace(/\./g, '\\.')
  if (metainfo.includes(`version="${baseVersion}"`)) {
    metainfo = metainfo.replace(
      new RegExp(`(<release version="${escaped}" date=")[^"]*(")`),
      `$1${releaseDate}$2`,
    )
    console.log(`  flatpak/metainfo: updated ${baseVersion} date → ${releaseDate}`)
  } else {
    const newRelease =
      `    <release version="${baseVersion}" date="${releaseDate}">\n` +
      `      <description>\n        <p>See release notes for details.</p>\n      </description>\n` +
      `    </release>\n`
    metainfo = metainfo.replace(/(<releases>\n)/, `$1${newRelease}`)
    console.log(`  flatpak/metainfo: added ${baseVersion} (${releaseDate})`)
  }
  fs.writeFileSync(flatpakMetainfo, metainfo)
}

// DOAP — prepend a <release> entry for this version (newest on top). Mirrors
// the existing <Version>/<revision>/<created>/<file-release> structure.
const doapFile = path.join(ROOT, 'fluux-messenger.doap')
if (fs.existsSync(doapFile)) {
  let doap = fs.readFileSync(doapFile, 'utf-8')
  if (doap.includes(`<revision>${baseVersion}</revision>`)) {
    console.log(`  fluux-messenger.doap: already has ${baseVersion}`)
  } else {
    const entry =
      `    <release>\n` +
      `      <Version>\n` +
      `        <revision>${baseVersion}</revision>\n` +
      `        <created>${releaseDate}</created>\n` +
      `        <file-release rdf:resource="https://github.com/processone/fluux-messenger/releases/tag/v${baseVersion}"/>\n` +
      `      </Version>\n` +
      `    </release>\n`
    doap = doap.replace(/(<!-- Releases -->\n)/, `$1${entry}`)
    fs.writeFileSync(doapFile, doap)
    console.log(`  fluux-messenger.doap: added ${baseVersion} (${releaseDate})`)
  }
}

// 6. Generate CHANGELOG.md from changelog.ts (entries already parsed up front)
console.log('\nGenerating CHANGELOG.md from changelog.ts...')

// Parse the changelog.ts file to extract entries
// Uses a state-machine approach to handle complex strings
function parseChangelogTs(content) {
  const entries = []

  // Find the array content after 'export const changelog'
  const arrayStart = content.indexOf('[', content.indexOf('export const changelog'))
  if (arrayStart === -1) return entries

  // Extract version/date pairs and their positions
  const versionRegex = /version:\s*'([^']+)'/g
  const dateRegex = /date:\s*'([^']+)'/g

  // Find all entry blocks by matching version patterns
  let versionMatch
  const versionPositions = []
  while ((versionMatch = versionRegex.exec(content)) !== null) {
    versionPositions.push({ version: versionMatch[1], index: versionMatch.index })
  }

  // For each version, find the corresponding date and sections
  for (let i = 0; i < versionPositions.length; i++) {
    const { version, index: versionIndex } = versionPositions[i]
    const nextVersionIndex = i < versionPositions.length - 1
      ? versionPositions[i + 1].index
      : content.length

    const entryContent = content.slice(versionIndex, nextVersionIndex)

    // Extract date (trim defensively so a stray trailing space in changelog.ts
    // never propagates into CHANGELOG.md / packaging metadata)
    const dateMatch = entryContent.match(/date:\s*'([^']+)'/)
    const date = dateMatch ? dateMatch[1].trim() : ''

    // Extract sections
    const sections = []
    const sectionTypeRegex = /type:\s*'(\w+)'/g
    let typeMatch

    while ((typeMatch = sectionTypeRegex.exec(entryContent)) !== null) {
      const type = typeMatch[1]
      const typeIndex = typeMatch.index

      // Find items array after this type
      const itemsStart = entryContent.indexOf('items:', typeIndex)
      if (itemsStart === -1) continue

      const arrayOpen = entryContent.indexOf('[', itemsStart)
      if (arrayOpen === -1) continue

      // Find matching closing bracket
      let depth = 1
      let arrayClose = arrayOpen + 1
      while (depth > 0 && arrayClose < entryContent.length) {
        if (entryContent[arrayClose] === '[') depth++
        else if (entryContent[arrayClose] === ']') depth--
        arrayClose++
      }

      const itemsContent = entryContent.slice(arrayOpen + 1, arrayClose - 1)

      // Extract strings - handle escaped quotes
      const items = []
      let inString = false
      let currentItem = ''
      let escapeNext = false

      for (let j = 0; j < itemsContent.length; j++) {
        const char = itemsContent[j]

        if (escapeNext) {
          currentItem += char
          escapeNext = false
          continue
        }

        if (char === '\\') {
          escapeNext = true
          continue
        }

        if (char === "'" && !inString) {
          inString = true
          currentItem = ''
        } else if (char === "'" && inString) {
          inString = false
          if (currentItem.trim()) {
            items.push(currentItem)
          }
        } else if (inString) {
          currentItem += char
        }
      }

      if (items.length > 0) {
        sections.push({ type, items })
      }
    }

    entries.push({ version, date, sections })
  }

  return entries
}

const entries = changelogEntries

if (entries.length === 0) {
  console.error('  Error: Could not parse changelog.ts')
  process.exit(1)
}

// Check if the target version exists in changelog.ts
const hasNewVersion = entries.some(e => e.version === baseVersion)
if (!hasNewVersion) {
  console.log(`  Warning: Version ${baseVersion} not found in changelog.ts`)
  console.log(`  Add the changelog entry to apps/fluux/src/data/changelog.ts first!`)
}

// Generate markdown
const sectionTitles = {
  added: 'Added',
  changed: 'Changed',
  fixed: 'Fixed',
  removed: 'Removed',
}

function listReleaseTags() {
  try {
    const output = execSync('git tag --list "v*"', { cwd: ROOT, encoding: 'utf-8' })
    return new Set(output.split('\n').filter(Boolean))
  } catch (e) {
    console.warn(`  Warning: could not list git tags, comparison links are omitted: ${e.message}`)
    return new Set()
  }
}

const releaseTags = listReleaseTags()

// GitHub comparison with the preceding changelog entry, or null when a tag is
// missing. The release being prepared is tagged after this script runs, and a
// prerelease tag keeps the suffix that its changelog entry does not have.
function comparisonUrl(index) {
  const previousEntry = entries[index + 1]
  if (!previousEntry) return null

  const isCurrent = entries[index].version === baseVersion
  const tag = `v${isCurrent ? version : entries[index].version}`
  const previousTag = `v${previousEntry.version}`
  if (!releaseTags.has(previousTag) || (!isCurrent && !releaseTags.has(tag))) return null

  return `${REPO_URL}/compare/${previousTag}...${tag}`
}

let markdown = `# Changelog

All notable changes to Fluux Messenger are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

`

for (const entry of entries) {
  markdown += `## [${entry.version}] - ${entry.date}\n\n`

  for (const section of entry.sections) {
    const title = sectionTitles[section.type] || section.type
    markdown += `### ${title}\n\n`
    for (const item of section.items) {
      markdown += `- ${item}\n`
    }
    markdown += '\n'
  }
}

// Link definitions turn the `[X.Y.Z]` headings into links.
entries.forEach((entry, index) => {
  const url = comparisonUrl(index)
  if (url) markdown += `[${entry.version}]: ${url}\n`
})

fs.writeFileSync(path.join(ROOT, CHANGELOG_MD), markdown)
console.log(`  Generated ${CHANGELOG_MD} with ${entries.length} releases`)

// 7. Generate RELEASE_NOTES.md (just the current version, for GitHub release body)
console.log('\nGenerating RELEASE_NOTES.md for auto-updater...')
const currentEntry = entries.find(e => e.version === baseVersion)
if (currentEntry) {
  let releaseNotes = `## What's New in v${version}\n\n`

  for (const section of currentEntry.sections) {
    const title = sectionTitles[section.type] || section.type
    releaseNotes += `### ${title}\n\n`
    for (const item of section.items) {
      releaseNotes += `- ${item}\n`
    }
    releaseNotes += '\n'
  }

  const changesUrl = comparisonUrl(entries.indexOf(currentEntry))
  const links = [`[Full Changelog](${REPO_URL}/blob/main/CHANGELOG.md)`]
  if (changesUrl) links.push(`[All changes](${changesUrl})`)
  releaseNotes += `---\n${links.join(' | ')}\n`

  fs.writeFileSync(path.join(ROOT, RELEASE_NOTES), releaseNotes)
  console.log(`  Generated ${RELEASE_NOTES}`)
} else {
  console.log(`  Skipped (version ${baseVersion} not in changelog.ts)`)
}

const currentBranch = spawnSync('git', ['branch', '--show-current'], { cwd: ROOT, encoding: 'utf-8' }).stdout?.trim()
const offMain = Boolean(currentBranch && currentBranch !== 'main')

// 8. Create git tag if requested
if (shouldTag) {
  console.log('\nCreating git tag...')
  try {
    execSync(`git tag -a v${version} -m "Release v${version}"`, { cwd: ROOT, stdio: 'inherit' })
    console.log(`  Created tag: v${version}`)
    if (!offMain && version !== baseVersion) console.log(`\n  To push: git push origin v${version}`)
  } catch (e) {
    console.error(`  Error creating tag: ${e.message}`)
  }
}

console.log('\n--- Release preparation complete ---\n')
console.log('Next steps:')
console.log('  1. Review the changes: git diff')
console.log('  2. Commit: git add -A && git commit -m "chore: bump version to ' + version + '"')
let step = 3
if (version === baseVersion) {
  console.log(`  ${step++}. For the approved Stable bridge only, check the release variables before tagging (or before pushing if already tagged):`)
  console.log('     Verify that DESKTOP_UPDATE_CHANNELS_ENABLED is true.')
  console.log(`     gh variable set DESKTOP_UPDATE_BRIDGE_VERSION --body ${version} --repo processone/fluux-messenger`)
  console.log('     If leaving the Beta-first rollout, clear its override:')
  console.log('     gh variable delete DESKTOP_UPDATE_BETA_FIRST_TAG --repo processone/fluux-messenger')
}
if (offMain) {
  const tagStep = shouldTag
    ? 'verify the local tag points to the reviewed commit on main before pushing it'
    : 'tag the reviewed commit on main'
  console.log(`  ${step++}. Merge through review, then follow docs/RELEASE.md to ${tagStep}.`)
  console.log(`  ${step}. If v${version} already exists on GitHub as an eligible protected tag, you can manually run Release:`)
  console.log(`     gh workflow run release.yml --repo processone/fluux-messenger --ref main -f tag=v${version}`)
  console.log(`     main supplies the workflow; v${version} supplies the build source.`)
} else {
  if (!shouldTag) {
    console.log(`  ${step++}. Create tag: git tag -a v${version} -m "Release v${version}"`)
  }
  console.log(`  ${step}. Push: git push origin main && git push origin v${version}`)
}
console.log('')
