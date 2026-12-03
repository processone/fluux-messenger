import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir,constants} from 'node:os'
import {randomBytes} from 'node:crypto'
import {privateProcess} from './hosted-command.mjs'
import {driverReadinessFailure} from './hosted-runtime.mjs'
import {nativeFailure} from './native-result.mjs'

async function directory(t) {
  const root=await mkdtemp(join(tmpdir(),'fluux-driver-status-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  return root
}

test('Early driver exit retains the observed status even for zero without publishing private process output',async t=>{
  const root=await directory(t)
  for(const status of [0,17]) {
    const marker=randomBytes(32).toString('base64url'),log=join(root,`exit-${status}.log`)
    const child=await privateProcess(process.execPath,['-e','process.stdin.pipe(process.stderr);process.stdin.on("end",()=>{process.exitCode=Number(process.argv[1])})',String(status)],{input:marker,log})
    try {
      const observed=await child.exited
      assert.equal(observed.code,status)
      const failure=nativeFailure(driverReadinessFailure(observed))
      assert.equal(failure.reasonCode,'driver-exit')
      assert.equal(failure.stage,'driver-readiness')
      assert.equal(failure.exitCode,status)
      assert.equal(failure.spawnFailed,false)
      assert.equal(JSON.stringify(failure).includes(marker),false)
      assert.equal((await readFile(log,'utf8')).includes(marker),true)
    } finally {await child.close()}
  }
})

test('Driver startup failure retains the actual spawn code without exposing its private executable path',async t=>{
  const root=await directory(t),program=join(root,'unavailable-'+randomBytes(16).toString('hex'))
  const child=await privateProcess(program,[],{log:join(root,'spawn-private.log')})
  try {
    const observed=await child.exited
    assert.equal(observed.spawnFailed,true)
    assert.equal(observed.errorCode,'ENOENT')
    const failure=nativeFailure(driverReadinessFailure(observed))
    assert.equal(failure.code,'ENOENT')
    assert.equal(failure.spawnFailed,true)
    assert.equal(failure.reasonCode,'driver-exit')
    assert.equal(JSON.stringify(failure).includes(program),false)
  } finally {await child.close()}
})

test('Owned process termination preserves an observed OS signal through both command and readiness diagnostics',async t=>{
  const root=await directory(t)
  const child=await privateProcess(process.execPath,['-e','require("node:net").createServer().listen(0,"127.0.0.1")'],{log:join(root,'termination-private.log')})
  try {
    await child.close()
    const observed=await child.exited
    let commandFailure
    try {await child.wait()}catch(error){commandFailure=error}
    assert.ok(commandFailure)
    const expected=typeof observed.signal==='string'&&Object.hasOwn(constants.signals,observed.signal)?observed.signal:undefined
    assert.equal(nativeFailure(commandFailure).signal,expected)
    assert.equal(nativeFailure(driverReadinessFailure(observed)).signal,expected)
    const marker=randomBytes(32).toString('hex')
    assert.equal(nativeFailure(Object.assign(commandFailure,{signal:marker})).signal,undefined)
  } finally {await child.close()}
})
