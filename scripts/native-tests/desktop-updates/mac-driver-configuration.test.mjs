import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
import * as runtime from './hosted-runtime.mjs'

test('The Apple Silicon journey passes the private driver configuration through the XCTest environment (captain-selected hand-off repair)',()=>{
  assert.equal(typeof runtime.injectMacDriverConfiguration,'function')
  const run={TestConfigurations:[{Name:'Test Scheme Action',TestTargets:[{BlueprintName:'ProofUITests',TestBundlePath:'__TESTHOST__/Contents/PlugIns/ProofUITests.xctest',EnvironmentVariables:{TERM:'dumb'}}]}]}
  const config={endpoint:'http://127.0.0.1:49152',token:'0123456789abcdef0123456789abcdef',application:'/private/tmp/native/Fluux.app',bundle:'/private/tmp/native/Fluux.app',identifier:'net.processone.fluux',evidence:'/private/tmp/proof',captures:'/private/tmp/captures'}
  runtime.injectMacDriverConfiguration(run,config)
  const environment=run.TestConfigurations[0].TestTargets[0].EnvironmentVariables
  assert.deepEqual(JSON.parse(environment.FLUUX_PROOF_CONFIG_JSON),config)
  assert.equal(environment.TERM,'dumb')
  assert.equal(Object.hasOwn(environment,'FLUUX_PROOF_CONFIG'),false)
})

test('The macOS driver rejects an ambiguous XCTest target before launching (captain-selected hand-off repair)',()=>{
  const run={TestConfigurations:[{Name:'Test Scheme Action',TestTargets:[]}]}
  assert.throws(()=>runtime.injectMacDriverConfiguration(run,{}),/Unexpected native UI test targets/)
  run.TestConfigurations[0].TestTargets.push({BlueprintName:'ProofUITests'},{BlueprintName:'OtherUITests'})
  assert.throws(()=>runtime.injectMacDriverConfiguration(run,{}),/Unexpected native UI test targets/)
})

test('The Swift driver decodes the handed-off settings and rejects missing or malformed input (captain-selected hand-off repair)',{skip:process.platform!=='darwin'},t=>{
  const root=mkdtempSync(join(tmpdir(),'fluux-proof-config-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const source=fileURLToPath(new URL('./mac-ui/ProofConfiguration.swift',import.meta.url))
  const fixture=fileURLToPath(new URL('./mac-ui/ProofConfigurationRegression.swift',import.meta.url))
  const executable=join(root,'config-regression')
  const compiler=spawnSync('swiftc',[source,fixture,'-o',executable],{encoding:'utf8'})
  assert.equal(compiler.status,0,compiler.stderr)
  const settings={endpoint:'http://127.0.0.1:49152',token:'0123456789abcdef0123456789abcdef',bundle:'/private/tmp/native/Fluux.app',identifier:'net.processone.fluux',evidence:'/private/tmp/proof',captures:'/private/tmp/captures'}
  const env={...process.env,FLUUX_PROOF_CONFIG_JSON:JSON.stringify(settings)}
  const valid=spawnSync(executable,[],{env,encoding:'utf8'})
  assert.equal(valid.status,0,valid.stderr)
  assert.deepEqual(JSON.parse(valid.stdout),settings)
  const malformed=spawnSync(executable,[],{env:{...env,FLUUX_PROOF_CONFIG_JSON:'{broken'},encoding:'utf8'})
  assert.notEqual(malformed.status,0)
  delete env.FLUUX_PROOF_CONFIG_JSON
  assert.notEqual(spawnSync(executable,[],{env,encoding:'utf8'}).status,0)
})
