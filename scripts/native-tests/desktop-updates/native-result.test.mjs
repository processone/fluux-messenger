import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,writeFile,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {privateProcess} from './hosted-command.mjs'
import {windowsResourceAction,nativeFailure,writeNativeResult} from './native-result.mjs'

async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),'fluux-native-result-'))
  const root=join(base,'private'),evidence=join(base,'selected')
  await mkdir(root);await mkdir(evidence)
  const children=[]
  t.after(async()=>{
    try {for(const child of children)await child.close()}
    finally {await rm(base,{recursive:true,force:true})}
  })
  return {base,root,evidence,children}
}

// Captured managed file-open exceptions cover the envelope without invoking Windows account or installer APIs.
const managedErrors=[
  {type:'System.Management.Automation.MethodInvocationException',hresult:-2146233087},
  {type:'System.IO.FileNotFoundException',hresult:-2147024894},
]
async function failedAction(f,action,{diagnostic='recorded',program=process.execPath,nativeErrors=managedErrors}={}) {
  const log=join(f.root,`${action}-private.log`),file=join(f.root,`${action}-failure-private.json`)
  const privateValue=randomBytes(32).toString('base64url')
  if(diagnostic==='recorded')await writeFile(file,JSON.stringify({action,errors:nativeErrors.map(item=>({...item,message:item.message??privateValue}))}))
  if(diagnostic==='invalid')await writeFile(file,'{broken')
  const child=await privateProcess(program,['-e','process.stdin.pipe(process.stdout);process.stdin.on("end",()=>{process.exitCode=7})'],{log,input:privateValue})
  f.children.push(child)
  let original,failure
  try {await windowsResourceAction(action,file,async()=>{
    try {await child.wait()}catch(error){original=error;throw error}
  })} catch(error) {failure=error}
  assert.ok(failure,'The real subprocess must fail')
  return {failure,original,privateValue,log}
}

test('Resource diagnostics preserve each claim, inspect and trust cause without publishing private native text',async t=>{
  const f=await fixture(t)
  for(const action of ['claim','inspect','trust']) {
    const {failure,original,privateValue,log}=await failedAction(f,action)
    assert.equal(failure.cause,original)
    const result=nativeFailure(new AggregateError([failure],'Disposable resource setup failed'))
    const detail=result.errors[0]
    assert.equal(detail.action,action)
    assert.equal(detail.diagnostic,'recorded')
    assert.deepEqual(detail.nativeErrors,managedErrors)
    assert.equal(detail.cause.exitCode,7)
    assert.equal(detail.cause.spawnFailed,false)
    assert.equal(JSON.stringify(result).includes(privateValue),false)
    assert.equal(await readFile(log,'utf8'),privateValue)
  }
})

test('Resource diagnostics keep the public reason emitted by the script-owned exception',async t=>{
  const f=await fixture(t)
  const owned={type:'ProofResourceFailure',hresult:-2146233088,message:'The fixture installation directory must start empty'}
  const {failure}=await failedAction(f,'claim',{nativeErrors:[owned]})
  assert.deepEqual(nativeFailure(failure).nativeErrors,[owned])
})

test('Resource diagnostics retain both the setup failure and the failed trust restoration',async t=>{
  const f=await fixture(t)
  const setup=await failedAction(f,'trust'),cleanup=await failedAction(f,'untrust')
  const detail=nativeFailure(new AggregateError([setup.failure,cleanup.failure],'Disposable resource setup failed'))
  assert.deepEqual(detail.errors.map(error=>error.action),['trust','untrust'])
  assert.deepEqual(detail.errors.map(error=>error.cause.exitCode),[7,7])
})

test('Missing or malformed resource diagnostics cannot replace the original command failure',async t=>{
  const f=await fixture(t)
  for(const diagnostic of ['missing','invalid']) {
    const {failure,original}=await failedAction(f,diagnostic==='missing'?'claim':'inspect',{diagnostic})
    assert.equal(failure.cause,original)
    assert.equal(failure.diagnostic,diagnostic)
    assert.equal(nativeFailure(failure).cause.exitCode,7)
  }
})

test('Resource diagnostics identify a command that could not start without printing its private path',async t=>{
  const f=await fixture(t)
  const {failure}=await failedAction(f,'claim',{diagnostic:'missing',program:join(f.root,'absent-command')})
  const detail=nativeFailure(failure)
  assert.equal(detail.cause.spawnFailed,true)
  assert.equal(detail.cause.code,'ENOENT')
  assert.equal(JSON.stringify(detail).includes(f.root),false)
})

test('Native results preserve private staging when the result cannot be written',async t=>{
  const f=await fixture(t)
  const {failure,privateValue,log}=await failedAction(f,'claim')
  const outcome={result:'incomplete',cleanup:'complete',failure:nativeFailure(new AggregateError([failure],'Disposable resource setup failed'))}
  await assert.rejects(writeNativeResult(join(f.base,'absent'),f.root,outcome,{discard:true}),{code:'ENOENT'})
  assert.equal(await readFile(log,'utf8'),privateValue)
  await writeNativeResult(f.evidence,f.root,outcome,{discard:true})
  const saved=JSON.parse(await readFile(join(f.evidence,'native-results.json'),'utf8'))
  assert.equal(saved.failure.errors[0].action,'claim')
  assert.equal(saved.failure.errors[0].cause.exitCode,7)
  assert.equal(JSON.stringify(saved).includes(privateValue),false)
  await assert.rejects(stat(f.root),{code:'ENOENT'})
})

test('An interim native failure result keeps staging available while restoration is pending',async t=>{
  const f=await fixture(t)
  const {failure,privateValue,log}=await failedAction(f,'trust')
  const outcome={result:'incomplete',cleanup:'pending',failure:nativeFailure(failure)}
  await writeNativeResult(f.evidence,f.root,outcome)
  assert.equal(JSON.parse(await readFile(join(f.evidence,'native-results.json'),'utf8')).cleanup,'pending')
  assert.equal(await readFile(log,'utf8'),privateValue)
})

test('A staging deletion failure cannot leave a completed native result',async t=>{
  const f=await fixture(t)
  await rm(f.root,{recursive:true})
  const outcome={result:'disposable-functional-pass',cleanup:'complete'}
  await assert.rejects(writeNativeResult(f.evidence,f.root,outcome,{discard:true}),{code:'ENOENT'})
  const saved=JSON.parse(await readFile(join(f.evidence,'native-results.json'),'utf8'))
  assert.equal(saved.result,'incomplete')
  assert.equal(saved.cleanup,'failed')
  assert.equal(saved.cleanupErrors.length,1)
})
