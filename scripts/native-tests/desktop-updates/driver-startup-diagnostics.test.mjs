import {test} from 'node:test'
import assert from 'node:assert/strict'
import * as runtime from './hosted-runtime.mjs'
import {nativeFailure} from './native-result.mjs'

test('The selected proof repair keeps a fixed driver failure reason without exposing its private log',()=>{
  const secret='private test configuration'
  const log=`Test runner exited before starting test execution\n${secret}\n`
  const error=runtime.driverReadinessFailure({code:65},log)
  const failure=nativeFailure(error)
  assert.equal(failure.driverDiagnostic,'runner-exited-before-start')
  assert.equal(JSON.stringify(failure).includes(secret),false)
  assert.equal(nativeFailure(runtime.driverReadinessFailure({code:65},null)).driverDiagnostic,'log-unavailable')
})

test('The selected proof repair identifies an invalid driver configuration without publishing test details',()=>{
  const log="/private/ProofUITests.swift:38: error: -[ProofUITests.ProofUITests testNativeCommands] : failed - proof-driver-failure=config-invalid\n"
  const failure=nativeFailure(runtime.driverReadinessFailure({code:65},log))
  assert.equal(failure.driverDiagnostic,'config-invalid')
  assert.equal(JSON.stringify(failure).includes('/private/'),false)
})

test('The selected proof repair reads the private driver log when the process exits before readiness',async t=>{
  const {mkdtemp,rm}=await import('node:fs/promises')
  const {join}=await import('node:path')
  const {tmpdir}=await import('node:os')
  const {randomBytes}=await import('node:crypto')
  const {privateProcess}=await import('./hosted-command.mjs')
  const {createDriverBridge}=await import('./driver-bridge.mjs')
  const root=await mkdtemp(join(tmpdir(),'fluux-driver-diagnostic-'))
  const bridge=await createDriverBridge(randomBytes(32).toString('hex'))
  const log=join(root,'private.log')
  const child=await privateProcess(process.execPath,['-e',"process.stderr.write('Test runner exited before starting test execution\\n');process.exitCode=65"],{log})
  t.after(async()=>{await child.close();await bridge.close();await rm(root,{recursive:true,force:true})})
  await assert.rejects(runtime.waitForDriverReadiness(bridge,child,log),error=>{
    const result=nativeFailure(error)
    assert.equal(result.driverDiagnostic,'runner-exited-before-start')
    assert.equal(result.exitCode,65)
    return true
  })
})
