import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const required = name => {
  assert.ok(process.env[name], `${name} is required; see the Linux GUI search probe documentation`)
  return resolve(process.env[name])
}
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')

// The regression is a separated slowdown for the same native key and result.
// A 50 ms margin avoids treating sampling/load noise as the observed >120 ms gap;
// this performance probe runs when its coverage changes, not on every change.
test('Linux desktop local search has no separated slowdown against the reference package', { timeout: 240000 }, () => {
  assert.equal(process.platform, 'linux')
  const app = required('FLUUX_SEARCH_APP')
  const reference = required('FLUUX_SEARCH_REFERENCE')
  const evidence = required('FLUUX_SEARCH_EVIDENCE')
  const temporary = required('FLUUX_SEARCH_TEMP')
  const candidateDigest = digest(app)
  const referenceDigest = digest(reference)
  assert.notEqual(candidateDigest, referenceDigest, 'Candidate and reference must be different executables, not identical bytes at different paths')
  const driver = resolve(process.env.FLUUX_TAURI_DRIVER ?? join(process.env.HOME, '.local/share/fluux-gui-tools/bin/tauri-driver'))
  const root = resolve(here, '../../..')
  for (const output of [evidence, temporary]) {
    const path = relative(root, output)
    assert.ok(path.startsWith('../'), 'Evidence and scratch directories must be outside the working copy')
  }
  mkdirSync(dirname(evidence), { recursive: true })
  mkdirSync(evidence)
  mkdirSync(temporary, { recursive: true })
  const directory = mkdtempSync(join(temporary, 'search-'))
  const provenance = {
    app: { sha256: candidateDigest }, reference: { sha256: referenceDigest },
    webkit: execFileSync('pkg-config', ['--modversion', 'webkit2gtk-4.1'], { encoding: 'utf8' }).trim(),
    os: execFileSync('uname', ['-sr'], { encoding: 'utf8' }).trim(),
  }
  writeFileSync(join(evidence, 'provenance.json'), JSON.stringify(provenance, null, 2))
  const arms = []
  try {
    for (const [label, binary] of [['reference-first', reference], ['candidate-first', app], ['candidate-last', app], ['reference-last', reference]]) {
      const config = join(directory, `${label}.json`)
      writeFileSync(config, JSON.stringify({ app: binary, driver, evidence, label }))
      execFileSync('bash', [join(here, 'search-sandbox.sh'), directory, evidence, process.execPath, join(here, 'search-worker.mjs'), config], {
        stdio: 'inherit', timeout: 55000, killSignal: 'SIGKILL',
      })
      const rows = JSON.parse(readFileSync(join(evidence, `${label}.json`), 'utf8'))
      assert.equal(rows.length, 3)
      for (const row of rows) {
        assert.equal(row.query, 'document')
        assert.equal(row.trusted, true)
        assert.equal(row.queryBeforeKey, 'documen')
        assert.equal(row.hitsBeforeKey, 0)
        assert.equal(row.count, 1)
        assert.equal(row.highlight, 'document')
        assert.equal(row.snippet, 'The packaging notes are in the release document.')
        assert.match(row.body, /The packaging notes are in the release document\./)
        assert.ok(row.elapsed > 0)
      }
      arms.push(rows.map(row => row.elapsed))
    }
    const comparisons = [[arms[1], arms[0]], [arms[2], arms[3]]].map(([candidate, baseline]) => ({
      candidate, reference: baseline, separatedSlowdown: Math.min(...candidate) - Math.max(...baseline) > 50,
    }))
    writeFileSync(join(evidence, 'comparison.json'), JSON.stringify(comparisons, null, 2))
    for (const comparison of comparisons) assert.equal(comparison.separatedSlowdown, false, JSON.stringify(comparison))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
