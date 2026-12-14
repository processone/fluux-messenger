import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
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


test('The light updater gate checkout exposes its parent and the native historical source',t=>{
  const root=mkdtempSync(join(tmpdir(),'fluux-history-policy-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const clone=join(root,'source')
  execFileSync('git',['clone','--shared','--no-checkout',process.cwd(),clone],{stdio:'pipe'})
  const {jobs}=YAML.parse(readFileSync('.github/workflows/branch-check.yml','utf8'))
  const updaterJobs=Object.values(jobs).filter(job=>job.steps.some(step=>step.run==='npm run test:desktop-updates'))
  assert.equal(updaterJobs.length,1,'One light job must run the full updater contracts')
  const checkout=updaterJobs[0].steps.find(step=>step.uses?.startsWith('actions/checkout@'))
  // Git treats HEAD as a shallow boundary even when its parent objects exist in the shared store.
  if(Number(checkout.with?.['fetch-depth']??1)!==0)writeFileSync(join(clone,'.git','shallow'),`${head}\n`)
  const git=args=>execFileSync('git',args,{cwd:clone,encoding:'utf8',stdio:'pipe'})
  assert.doesNotThrow(()=>git(['rev-parse','HEAD^']))
  const baseline=steps.find(step=>step.env?.CANDIDATE_BASELINE_COMMIT).env.CANDIDATE_BASELINE_COMMIT
  assert.doesNotThrow(()=>git(['cat-file','-e',`${baseline}:apps/fluux/src-tauri/tauri.conf.json`]))
  t.diagnostic('Real shared repository: parent and native historical configuration are readable under the light checkout policy')
})
