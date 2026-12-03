import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomBytes} from 'node:crypto'
import {privateProcess} from './hosted-command.mjs'
import {createDriverBridge} from './driver-bridge.mjs'
import {waitForDriverReadiness} from './hosted-runtime.mjs'
import {nativeFailure} from './native-result.mjs'

async function environment(t) {
  const root=await mkdtemp(join(tmpdir(),'fluux-driver-status-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const bridge=await createDriverBridge(randomBytes(32).toString('hex'))
  t.after(()=>bridge.close())
  return {root,bridge}
}

test('Early driver exit retains the observed status even for zero without publishing private process output',async t=>{
  const {root,bridge}=await environment(t)
  for(const status of [0,17]) {
    const marker=randomBytes(32).toString('base64url'),log=join(root,`exit-${status}.log`)
    const child=await privateProcess(process.execPath,['-e','process.stdin.pipe(process.stderr);process.stdin.on("end",()=>{process.exitCode=Number(process.argv[1])})',String(status)],{input:marker,log})
    try {
      await assert.rejects(waitForDriverReadiness(bridge,child),error=>{
        const failure=nativeFailure(error)
        assert.equal(failure.reasonCode,'driver-exit')
        assert.equal(failure.stage,'driver-readiness')
        assert.equal(failure.exitCode,status)
        assert.equal(failure.spawnFailed,false)
        assert.equal(JSON.stringify(failure).includes(marker),false)
        return true
      })
      assert.equal((await readFile(log,'utf8')).includes(marker),true)
    } finally {await child.close()}
  }
})

test('Driver startup failure retains the actual spawn code without exposing its private executable path',async t=>{
  const {root,bridge}=await environment(t),program=join(root,'unavailable-'+randomBytes(16).toString('hex'))
  const child=await privateProcess(program,[],{log:join(root,'spawn-private.log')})
  try {
    await assert.rejects(waitForDriverReadiness(bridge,child),error=>{
      const failure=nativeFailure(error)
      assert.equal(failure.code,'ENOENT')
      assert.equal(failure.spawnFailed,true)
      assert.equal(failure.reasonCode,'driver-exit')
      assert.equal(JSON.stringify(failure).includes(program),false)
      return true
    })
  } finally {await child.close()}
})

test('Owned process termination preserves an independently sent SIGTERM where supported through command and readiness diagnostics',async t=>{
  const {root,bridge}=await environment(t),terminationSignal='SIGTERM'
  const child=await privateProcess(process.execPath,['-e','require("node:net").createServer().listen(0,"127.0.0.1")'],{log:join(root,'termination-private.log')})
  try {
    let readinessFailure
    const readiness=assert.rejects(waitForDriverReadiness(bridge,child),error=>{
      readinessFailure=nativeFailure(error)
      assert.equal(readinessFailure.reasonCode,'driver-exit')
      return true
    })
    assert.ok(Number.isInteger(child.pid))
    if(process.platform==='win32')await child.close()
    else process.kill(child.pid,terminationSignal)
    await readiness
    let commandFailure
    try {await child.wait()}catch(error){commandFailure=error}
    assert.ok(commandFailure)
    if(process.platform!=='win32') {
      assert.equal((await child.exited).signal,terminationSignal)
      assert.equal(nativeFailure(commandFailure).signal,terminationSignal)
      assert.equal(readinessFailure.signal,terminationSignal)
    }
    const marker=randomBytes(32).toString('hex')
    assert.equal(nativeFailure(Object.assign(commandFailure,{signal:marker})).signal,undefined)
  } finally {await child.close()}
})
