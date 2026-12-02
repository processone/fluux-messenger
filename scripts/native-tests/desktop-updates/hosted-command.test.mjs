import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {privateProcess} from './hosted-command.mjs'

async function fixture(t,args,input,env) {
  const root=await mkdtemp(join(tmpdir(),'fluux-proof-process-')),log=join(root,'process.log')
  let child,exited=false
  t.after(async()=>{
    try{await child?.close()}finally{
      if(child&&!exited)try{process.kill(child.pid,'SIGKILL')}catch(error){if(error.code!=='ESRCH')throw error}
      await child?.exited
      await rm(root,{recursive:true,force:true})
    }
  })
  child=await privateProcess(process.execPath,args,{log,input,env})
  child.exited.then(()=>{exited=true})
  return {child,log}
}

test('Native proof subprocesses receive private stdin and retain output in a newly owned log',async t=>{
  const {child,log}=await fixture(t,['-e','process.stdin.pipe(process.stdout)'],'Native proof readiness\n')
  await child.wait()
  assert.equal(await readFile(log,'utf8'),'Native proof readiness\n')
  if(process.platform!=='win32')assert.equal((await stat(log)).mode&0o777,0o600)
  await assert.rejects(privateProcess(process.execPath,['-e','process.exit(0)'],{log}),{code:'EEXIST'})
})

test('Native proof subprocess failures remain failures rather than completed qualification',async t=>{
  const {child}=await fixture(t,['-e','process.exit(7)'])
  await assert.rejects(child.wait(),/proof process/)
  assert.equal((await child.exited).code,7)
})

test('Native proof cleanup waits until its owned subprocess is no longer running',async t=>{
  const {child}=await fixture(t,['-e','setInterval(()=>{},1000)'])
  assert.doesNotThrow(()=>process.kill(child.pid,0))
  await child.close()
  assert.throws(()=>process.kill(child.pid,0),{code:'ESRCH'})
})

test('Native proof subprocesses inherit their fixture environment without unrelated authentication tokens',async t=>{
  const profile='isolated-native-profile'
  const {child,log}=await fixture(t,['-e','process.stdout.write(JSON.stringify({profile:process.env.NATIVE_PROOF_PROFILE,token:process.env.NATIVE_PROOF_TEST_TOKEN??null}))'],undefined,{...process.env,NATIVE_PROOF_PROFILE:profile,NATIVE_PROOF_TEST_TOKEN:'disposable-authentication-marker'})
  await child.wait()
  assert.deepEqual(JSON.parse(await readFile(log,'utf8')),{profile,token:null})
})
