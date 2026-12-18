import { execFileSync } from 'node:child_process'
import { globSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'

// Include both import and require conditions for every public subpath.
function declarationPaths(exports) {
  return Object.entries(exports).flatMap(([key, value]) => {
    if (typeof value === 'object' && value) return declarationPaths(value)
    return key === 'types' ? [value] : []
  })
}

function needsBuild(root, dir, manifest) {
  const config = join(dir, 'tsconfig.build.json')
  const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(error) { throw new Error(String(error.messageText)) },
  })
  // Deleted files disappear from fileNames but change their parent directory.
  const directories = globSync('src/**/', { cwd: dir, exclude: parsed.raw.exclude })
  const inputs = [
    join(root, 'package-lock.json'), join(dir, 'package.json'), join(dir, 'tsup.config.ts'),
    config, ...(parsed.options.configFile.extendedSourceFiles ?? []), ...parsed.fileNames,
    ...directories.map(path => join(dir, path)),
  ]
  const newest = Math.max(...inputs.map(file => statSync(file).mtimeMs))
  const declarations = new Set(declarationPaths(manifest.exports).map(file => resolve(dir, file)))

  // tsup splits shared types into hashed chunks. Follow local imports so a
  // partial dist cannot pass just because every public entry point survived.
  for (const file of declarations) {
    const stat = statSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || !stat.size || stat.mtimeMs < newest) return true
    const { importedFiles } = ts.preProcessFile(readFileSync(file, 'utf8'))
    for (const { fileName } of importedFiles) {
      if (/^\.\.?\/.*\.c?js$/.test(fileName)) {
        const types = fileName.replace(/\.(c?)js$/, '.d.$1ts')
        declarations.add(resolve(dirname(file), types))
      }
    }
  }
  return declarations.size === 0
}

export function ensureDeclarations(root, build) {
  for (const workspace of ['fluux-sdk', 'omemo']) {
    const dir = join(root, 'packages', workspace)
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (needsBuild(root, dir, manifest)) build(manifest.name)
  }
}

if (import.meta.main) {
  ensureDeclarations(process.cwd(), name => {
    console.log(`[pretypecheck] Building ${name} (missing or stale declarations)`)
    const args = ['run', 'build', '--workspace', name]
    const cli = process.env.npm_execpath
    execFileSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args, { stdio: 'inherit' })
  })
}
