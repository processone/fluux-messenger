import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {privateProcess} from './hosted-command.mjs'

test('The chosen cleanup repair stops an owned command that exceeds its deadline',async t=>{
  const root=await mkdtemp(join(tmpdir(),'fluux-cleanup-deadline-'))
  const child=await privateProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{log:join(root,'private.log')})
  t.after(async()=>{await child.close();await rm(root,{recursive:true,force:true})})
  let timer
  try {
    await assert.rejects(Promise.race([child.wait({timeoutMs:100}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Cleanup did not stop')),1000)})]),{code:'PROOF_TIMEOUT'})
    assert.throws(()=>process.kill(child.pid,0),{code:'ESRCH'})
  } finally {clearTimeout(timer)}
})

test('The selected repair bounds certificate removal and records a failed cleanup while continuing later restoration',async t=>{
  const {restoreMacTrust}=await import('./hosted-resources.mjs')
  const {runNativeProof}=await import('./native-result.mjs')
  const root=await mkdtemp(join(tmpdir(),'fluux-proof-cleanup-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  let child,restored=false
  t.after(()=>child?.close())
  const outcome={result:'incomplete',cleanup:'pending'}
  const success=await runNativeProof({root,evidence:root,outcome,record:()=>{},work:async()=>{},cleanup:[async()=>{
    await restoreMacTrust({authority:'/disposable-proof/authority.pem',system:'/Library/Keychains/System.keychain',fingerprint:'ABCD',record:()=>{},hasCertificate:()=>false,run:async(_program,_args,options)=>{
      assert.ok(options?.timeoutMs>0&&options.timeoutMs<=30_000)
      child=await privateProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{log:join(root,'certificate-command-private.log')})
      await child.wait({timeoutMs:100})
    }})
  },async()=>{restored=true}]})
  assert.equal(success,false)
  assert.equal(restored,true)
  assert.equal(outcome.cleanup,'failed')
  assert.equal(outcome.cleanupErrors[0].code,'PROOF_TIMEOUT')
})

test('The selected repair invokes the owned process-group terminator on timeout',async t=>{
  const root=await mkdtemp(join(tmpdir(),'fluux-proof-group-'))
  const child=await privateProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{log:join(root,'group-private.log')})
  t.after(async()=>{await child.close();await rm(root,{recursive:true,force:true})})
  await assert.rejects(child.wait({timeoutMs:100,stopGroup:async pid=>{
    if(process.platform==='darwin')execFileSync('/bin/kill',['-KILL','--',`-${pid}`])
    else process.kill(pid,'SIGKILL')
  }}),{code:'PROOF_TIMEOUT'})
  assert.equal((await child.exited).signal,'SIGKILL')
})
