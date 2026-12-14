// Run from the repository root. The output is a standalone Flathub checkout.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import toml from '@iarna/toml'
import YAML from 'yaml'

function npmSources(lock) {
  // npm ci can retrieve tarballs by integrity without a registry metadata index.
  const files = new Map()
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (pkg.link || !path.split('/').includes('node_modules')) continue
    if (!pkg.resolved?.startsWith('https://registry.npmjs.org/') ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity)) {
      throw new Error(`Unsupported npm source: ${path}`)
    }
    const hash = Buffer.from(pkg.integrity.slice(7), 'base64').toString('hex')
    files.set(hash, {
      type: 'file', url: pkg.resolved, sha512: hash,
      dest: `.npm/_cacache/content-v2/sha512/${hash.slice(0, 2)}/${hash.slice(2, 4)}`,
      'dest-filename': hash.slice(4),
    })
  }
  return [...files.values()]
}

function cargoSources(lock) {
  const sources = []
  for (const { name, version, source, checksum } of lock.package) {
    if (!source) continue // workspace/path dependency
    if (source !== 'registry+https://github.com/rust-lang/crates.io-index' ||
        !/^[a-f0-9]{64}$/.test(checksum)) {
      throw new Error(`Unsupported Cargo source: ${name} ${version}`)
    }
    const crate = `${name}-${version}`
    const dest = `vendor/${crate}`
    sources.push({
      type: 'archive', 'archive-type': 'tar-gzip',
      url: `https://static.crates.io/crates/${name}/${crate}.crate`,
      sha256: checksum, dest,
    }, {
      type: 'inline', dest, 'dest-filename': '.cargo-checksum.json',
      contents: JSON.stringify({ package: checksum, files: {} }),
    })
  }
  sources.push({
    type: 'inline', dest: '.cargo', 'dest-filename': 'config.toml',
    contents: '[source.crates-io]\nreplace-with = "vendored"\n[source.vendored]\ndirectory = "vendor"\n',
  })
  return sources
}

const output = process.argv[2]
if (!output || process.argv.length !== 3) throw new Error('Usage: node scripts/flatpak-source.mjs NEW_DIRECTORY')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
const commit = git('rev-parse', 'HEAD').trim()
// Resolve both lockfiles from the same commit the builders will clone.
const npm = npmSources(JSON.parse(git('show', commit + ':package-lock.json')))
const cargo = cargoSources(toml.parse(git('show', commit + ':apps/fluux/src-tauri/Cargo.lock')))
const base = 'packaging/flatpak'
const filename = 'net.processone.fluux.yaml'
const { modules, ...manifest } = YAML.parse(readFileSync(join(base, filename), 'utf8'))
manifest['runtime-version'] = '51'
delete manifest['appstream-compose']
manifest['sdk-extensions'] = [
  'org.freedesktop.Sdk.Extension.node24',
  'org.freedesktop.Sdk.Extension.rust-stable',
]
manifest.modules = modules
const app = modules.find(module => module.name === 'fluux-messenger')
app['build-options'] = {
  'append-path': '/usr/lib/sdk/node24/bin:/usr/lib/sdk/rust-stable/bin',
  env: { CARGO_NET_OFFLINE: 'true', npm_config_offline: 'true' },
}
app.sources = [
  { type: 'git', url: 'https://github.com/processone/fluux-messenger.git', commit },
  'npm-sources.json',
  'cargo-sources.json',
]
// Stage the same files as release.yml, then share all install commands.
app['build-commands'].unshift(
  'npm ci --offline --cache="$PWD/.npm" --no-audit --no-fund',
  'npm run build:sdk',
  'cd apps/fluux && npm run tauri build -- --no-bundle -- --locked',
  'cp apps/fluux/src-tauri/target/release/fluux fluux-messenger',
  'cp packaging/debian/fluux-messenger.desktop .',
  'cp apps/fluux/src-tauri/icons/128x128.png fluux-messenger.png',
  'cp apps/fluux/src-tauri/icons/256x256.png fluux-messenger-256.png',
  'cp packaging/flatpak/net.processone.fluux.metainfo.xml .',
)

mkdirSync(output)
cpSync(join(base, 'modules'), join(output, 'modules'), { recursive: true })
writeFileSync(join(output, filename), YAML.stringify(manifest, { lineWidth: 0 }))
for (const [name, sources] of Object.entries({ npm, cargo })) {
  writeFileSync(join(output, name + '-sources.json'), JSON.stringify(sources, null, 2) + '\n')
}
