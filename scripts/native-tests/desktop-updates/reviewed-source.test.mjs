import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {execFileSync,spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'

const require=createRequire(import.meta.url)
const YAML=createRequire(require.resolve('patch-package/package.json'))('yaml')

const workflow=YAML.parse(readFileSync('.github/workflows/platform-native.yml','utf8'))
const steps=workflow.jobs['desktop-update-candidates'].steps
const guard=steps[0]
const head=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
const previous=execFileSync('git',['rev-parse','HEAD^'],{encoding:'utf8'}).trim()
const bash=process.platform==='win32'?join(process.env.ProgramFiles,'Git','bin','bash.exe'):'bash'
const check=(expected,selected)=>{
  const values={'${{ inputs.expected_commit }}':expected,'${{ github.sha }}':selected}
  const environment=Object.fromEntries(Object.entries(guard.env).map(([name,value])=>{
    assert.ok(Object.hasOwn(values,value),'The source guard must use the dispatch input and selected workflow commit')
    return [name,values[value]]
  }))
  return spawnSync(bash,['--noprofile','--norc','-e','-o','pipefail','-c',guard.run],{env:{...process.env,...environment},encoding:'utf8'})
}

test('Native dispatch qualification accepts only the reviewed full commit before any checkout or setup',t=>{
  assert.equal(guard.id,'reviewed-source')
  const accepted=check(head,head)
  assert.equal(accepted.status,0,accepted.stderr)
  for(const [expected,selected] of [[head,previous],['',head],[head.slice(0,8),head]]) {
    const rejected=check(expected,selected)
    assert.notEqual(rejected.status,0)
    assert.match(rejected.stderr,/not the reviewed commit/)
  }
  assert.equal(steps[1].with.ref,'${{ inputs.expected_commit }}')
  t.diagnostic('Actual pre-checkout guard: reviewed source accepted; moved, missing and abbreviated source rejected')
})
