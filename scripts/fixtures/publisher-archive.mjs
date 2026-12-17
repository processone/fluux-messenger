import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const runnerArchive = {
  create: cwd => execFileSync('zip', ['-q', '-r', '-', 'manifest.json', 'files'], {cwd}),
}

// Model only the external ZIP tool; the publisher still verifies the downloaded digest and exact members.
export const portableArchive = {
  create(root) {
    const names = ['manifest.json', ...readdirSync(join(root, 'files')).map(name => `files/${name}`)]
    const members = names.map(name => [name, readFileSync(join(root, name)).toString('base64')])
    return Buffer.from(JSON.stringify(members))
  },
  unzip([operation, path, name], options) {
    const members = new Map(JSON.parse(readFileSync(path, 'utf8')))
    if (operation === '-Z1') return [...members.keys()].join('\n') + '\n'
    if (operation !== '-p' || !members.has(name)) throw new Error('Unexpected fixture archive operation')
    writeFileSync(options.stdio[1], Buffer.from(members.get(name), 'base64'))
  },
}
