import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,writeFile,rm,stat,rename,unlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {privateProcess} from './hosted-command.mjs'
import {nativeUI} from './native-ui.mjs'
import {windowsResourceAction,nativeFailure,writeNativeResult,setupRollbackFailure,runNativeProof,readinessFailure} from './native-result.mjs'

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

// Claim diagnostics must survive staging deletion; this owns encoding, not the Windows API's registration reading.
test('Resource diagnostics persist MSI state and canonical identity after private staging deletion',async t=>{
  const configuration=JSON.parse(await readFile(new URL('../../../apps/fluux/src-tauri/tauri.conf.json',import.meta.url),'utf8'))
  const productCode=`{${configuration.bundle.windows.wix.upgradeCode}}`
  for(const productState of [-2,0,2,5]) {
    const f=await fixture(t)
    const msi={productCode,productState}
    const owned={type:'ProofResourceFailure',hresult:-2146233088,message:'Existing candidate MSI registration prevents qualification',msi}
    const {failure,privateValue}=await failedAction(f,'claim',{nativeErrors:[owned]})
    const outcome=initialOutcome()
    const complete=await runNativeProof({...f,outcome,record:()=>{},work:async()=>{throw failure},cleanup:[]})
    assert.equal(complete,false)
    await assert.rejects(stat(f.root),{code:'ENOENT'})
    const saved=JSON.parse(await readFile(join(f.evidence,'native-results.json'),'utf8'))
    assert.equal(saved.result,'incomplete')
    assert.equal(saved.failure.action,'claim')
    assert.deepEqual(saved.failure.nativeErrors,[owned])
    assert.equal(saved.failure.cause.exitCode,7)
    assert.equal(JSON.stringify(saved).includes(privateValue),false)
  }
})

test('Resource diagnostics retain numeric MSI failure with a missing or private non-GUID identity',async t=>{
  for(const productCode of [null,'','private-package-identity-not-for-public-output']) {
    const f=await fixture(t)
    const owned={type:'ProofResourceFailure',hresult:-2146233088,message:'Existing candidate MSI registration prevents qualification',msi:{productCode,productState:-2}}
    const {failure,original}=await failedAction(f,'claim',{nativeErrors:[owned]})
    const saved=nativeFailure(failure)
    assert.equal(failure.cause,original)
    assert.equal(saved.diagnostic,'recorded')
    assert.deepEqual(saved.nativeErrors[0].msi,{productCode:null,productState:-2})
    assert.equal(JSON.stringify(saved).includes('private-package-identity-not-for-public-output'),false)
  }
})

test('Resource diagnostics reject non-integer and out-of-range MSI state without losing the command cause',async t=>{
  for(const productState of ['-2',null,2.5,2147483648,-2147483649]) {
    const f=await fixture(t)
    const owned={type:'ProofResourceFailure',hresult:-2146233088,msi:{productCode:null,productState}}
    const {failure,original}=await failedAction(f,'claim',{nativeErrors:[owned]})
    const saved=nativeFailure(failure)
    assert.equal(failure.cause,original)
    assert.equal(saved.diagnostic,'invalid')
    assert.equal(saved.nativeErrors,undefined)
    assert.equal(saved.cause.exitCode,7)
  }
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

function privateCommandFailure() {
  const privateValue=randomBytes(32).toString('base64url')
  try {execFileSync(process.execPath,['-e','process.stdin.pipe(process.stderr);process.stdin.on("end",()=>{process.exitCode=7})'],{input:privateValue,stdio:['pipe','pipe','pipe']})}
  catch(error) {
    assert.equal(error.status,7)
    assert.equal(error.message.includes(privateValue),true)
    return {error,privateValue}
  }
  assert.fail('The real command must reject its input')
}

const initialOutcome=()=>({result:'incomplete',cleanup:'pending',scenarios:[]})

test('The controller retains staging after a failed setup rollback without an assigned resource handle',async t=>{
  const f=await fixture(t),{error}=privateCommandFailure(),outcome=initialOutcome()
  let resource
  const complete=await runNativeProof({...f,outcome,record:()=>{},work:async()=>{
    const setup=async()=>{
      const rollbackErrors=[]
      try {await rm(join(f.root,'missing-rollback-resource'))}catch(cleanup){rollbackErrors.push(cleanup)}
      throw setupRollbackFailure(error,rollbackErrors)
    }
    resource=await setup()
  },cleanup:[async()=>{await resource?.close()}]})
  assert.equal(complete,false)
  assert.equal(resource,undefined)
  const saved=JSON.parse(await readFile(join(f.evidence,'native-results.json'),'utf8'))
  assert.equal(saved.cleanup,'failed')
  assert.equal(saved.result,'incomplete')
  assert.equal(saved.failure.restorationIncomplete,true)
  assert.equal((await stat(f.root)).isDirectory(),true)
})

test('Nested setup rollback failures survive an outer resource setup wrapper',async t=>{
  const f=await fixture(t),{error}=privateCommandFailure(),outcome=initialOutcome()
  let rollback
  try {await readFile(join(f.root,'missing-original-settings'))}catch(failure){rollback=failure}
  const nested=setupRollbackFailure(error,[rollback])
  const wrapped=setupRollbackFailure(new Error('Outer setup failed',{cause:nested}),[])
  const complete=await runNativeProof({...f,outcome,record:()=>{},work:async()=>{throw wrapped},cleanup:[]})
  assert.equal(complete,false)
  assert.equal(JSON.parse(await readFile(join(f.evidence,'native-results.json'),'utf8')).cleanup,'failed')
  assert.equal((await stat(f.root)).isDirectory(),true)
})

test('The controller excludes real private command text from the result, reason and journal',async t=>{
  for(const aggregate of [false,true]) {
    const f=await fixture(t),{error,privateValue}=privateCommandFailure(),outcome=initialOutcome()
    const journal=join(f.evidence,'native-events.jsonl')
    let privateDetailsRetained=false
    const complete=await runNativeProof({...f,outcome,record:event=>writeFile(journal,JSON.stringify(event)+'\n'),work:async()=>{
      throw aggregate?new AggregateError([error],error.message):error
    },cleanup:[async()=>{privateDetailsRetained=(await readFile(join(f.root,'controller-error-private.log'),'utf8')).includes(privateValue)}]})
    assert.equal(complete,false)
    assert.equal(privateDetailsRetained,true)
    const result=await readFile(join(f.evidence,'native-results.json'),'utf8')
    assert.equal(result.includes(privateValue),false)
    assert.equal((await readFile(journal,'utf8')).includes(privateValue),false)
    const saved=JSON.parse(result)
    assert.equal(saved.reason,'Native proof operation failed')
    assert.equal(aggregate?saved.failure.errors[0].exitCode:saved.failure.exitCode,7)
  }
})

test('Native completion is published only after a non-passing checkpoint and successful staging removal',async t=>{
  const f=await fixture(t)
  const outcome={result:'disposable-functional-pass',cleanup:'complete'}
  let checkpoint,stagingExisted
  await writeNativeResult(f.evidence,f.root,outcome,{discard:true,remove:async(path,options)=>{
    checkpoint=JSON.parse(await readFile(join(f.evidence,'native-results.json'),'utf8'))
    stagingExisted=(await stat(path)).isDirectory()
    await rm(path,options)
  }})
  assert.equal(stagingExisted,true)
  assert.equal(checkpoint.result,'incomplete')
  assert.equal(checkpoint.cleanup,'pending')
  assert.equal(JSON.parse(await readFile(join(f.evidence,'native-results.json'),'utf8')).result,'disposable-functional-pass')
})

test('Failed staging deletion and a failed corrective write leave a valid non-passing checkpoint',async t=>{
  const f=await fixture(t),held=join(f.base,'retained-selected')
  const outcome={result:'disposable-functional-pass',cleanup:'complete'}
  await assert.rejects(writeNativeResult(f.evidence,f.root,outcome,{discard:true,remove:async path=>{
    await rename(f.evidence,held)
    await writeFile(f.evidence,'A file now prevents result-directory writes')
    await unlink(path)
  }}),error=>error instanceof AggregateError&&error.errors.length===2)
  const checkpoint=JSON.parse(await readFile(join(held,'native-results.json'),'utf8'))
  assert.equal(checkpoint.result,'incomplete')
  assert.equal(checkpoint.cleanup,'pending')
  assert.equal((await stat(f.root)).isDirectory(),true)
})

test('Interruption during a partial final write cannot truncate the previous non-passing checkpoint',async t=>{
  const f=await fixture(t)
  const script=`
    const fs=await import('node:fs/promises');
    const {syncBuiltinESMExports}=await import('node:module');
    const {readFileSync}=await import('node:fs');
    const config=JSON.parse(readFileSync(0,'utf8'));
    const original=fs.default.writeFile;let writes=0;
    fs.default.writeFile=async(path,data,options)=>{
      if(++writes===2){await original(path,data.slice(0,1),options);process.exit(17)}
      return original(path,data,options);
    };
    syncBuiltinESMExports();
    const {writeNativeResult}=await import(config.module);
    await writeNativeResult(config.evidence,config.root,{result:'disposable-functional-pass',cleanup:'complete'},{discard:true});
  `
  assert.throws(()=>execFileSync(process.execPath,['--input-type=module','-e',script],{input:JSON.stringify({root:f.root,evidence:f.evidence,module:new URL('./native-result.mjs',import.meta.url).href}),stdio:['pipe','pipe','pipe']}),error=>error.status===17)
  const bytes=await readFile(join(f.evidence,'native-results.json'),'utf8')
  let checkpoint
  assert.doesNotThrow(()=>{checkpoint=JSON.parse(bytes)})
  assert.equal(checkpoint.result,'incomplete')
  assert.equal(checkpoint.cleanup,'pending')
})

// Interrupted native restoration must identify its active action, not turn a pending checkpoint into success.
test('The controller retains the active cleanup action when its process exits during restoration',async t=>{
  const f=await fixture(t),first=join(f.root,'first-action-pending')
  await writeFile(first,'Owned fixture cleanup marker')
  const script=`
    const fs=await import('node:fs/promises');
    const {readFileSync}=await import('node:fs');
    const config=JSON.parse(readFileSync(0,'utf8'));
    const {runNativeProof,readinessFailure}=await import(config.module);
    await runNativeProof({...config,outcome:{result:'disposable-functional-pass',cleanup:'complete',scenarios:[]},record:()=>{},
      work:async()=>{throw readinessFailure('account-readiness')},
      cleanup:[async()=>{await fs.unlink(config.first)},async()=>{process.exit(17)},async()=>{await fs.rm(config.root,{recursive:true})}]});
  `
  assert.throws(()=>execFileSync(process.execPath,['--input-type=module','-e',script],{input:JSON.stringify({root:f.root,evidence:f.evidence,first,module:new URL('./native-result.mjs',import.meta.url).href}),stdio:['pipe','pipe','pipe']}),error=>error.status===17)
  const checkpoint=JSON.parse(await readFile(join(f.evidence,'native-results.json'),'utf8'))
  assert.equal(checkpoint.cleanupAction,1)
  assert.equal(checkpoint.result,'incomplete')
  assert.equal(checkpoint.cleanup,'pending')
  assert.equal(checkpoint.failure.reasonCode,'account-readiness')
  await assert.rejects(stat(first),{code:'ENOENT'})
  assert.equal((await stat(f.root)).isDirectory(),true)
})

test('The controller cannot publish completion when a caller throws empty command output',async t=>{
  const f=await fixture(t),{error}=privateCommandFailure(),outcome=initialOutcome()
  const empty=error.stdout.toString('utf8')
  assert.equal(empty,'')
  const complete=await runNativeProof({...f,outcome,record:()=>{},work:async()=>{throw empty},cleanup:[]})
  assert.equal(complete,false)
  const selected=JSON.parse(await readFile(join(f.evidence,'native-results.json'),'utf8'))
  assert.equal(selected.result,'incomplete')
})

test('Fixed readiness stage and reason codes remain distinct after cleanup without publishing private text',async t=>{
  const codes=['driver-exit','driver-timeout','account-readiness'],reasons=[]
  for(const reasonCode of codes) {
    const f=await fixture(t),{error,privateValue}=privateCommandFailure(),outcome=initialOutcome()
    let failure
    if(reasonCode==='account-readiness') {
      try {await nativeUI({}, {timeout:0}).until(async()=>false,Boolean,'account UI','account-readiness')}
      catch(observed) {failure=observed}
    } else failure=readinessFailure(reasonCode)
    assert.ok(failure)
    failure.message=error.message
    failure.cause=error
    const journal=join(f.evidence,'native-events.jsonl')
    const complete=await runNativeProof({...f,outcome,record:event=>writeFile(journal,JSON.stringify(event)+'\n'),work:async()=>{throw failure},cleanup:[]})
    assert.equal(complete,false)
    const selected=await readFile(join(f.evidence,'native-results.json'),'utf8'),events=await readFile(journal,'utf8')
    const saved=JSON.parse(selected),event=JSON.parse(events)
    assert.equal(saved.result,'incomplete')
    assert.equal(saved.cleanup,'complete')
    assert.equal(saved.failure.reasonCode,reasonCode)
    assert.equal(saved.failure.stage,reasonCode==='account-readiness'?'account-readiness':'driver-readiness')
    assert.deepEqual(event.failure,saved.failure)
    assert.equal(event.reason,saved.reason)
    assert.equal(saved.failure.cause.exitCode,7)
    assert.equal(selected.includes(privateValue)||events.includes(privateValue),false)
    await assert.rejects(stat(f.root),{code:'ENOENT'})
    reasons.push(saved.reason)
    assert.throws(()=>readinessFailure(privateValue),/Invalid native readiness failure/)
  }
  assert.equal(new Set(reasons).size,3)
  for(const reasonCode of ['constructor','__proto__'])assert.throws(()=>readinessFailure(reasonCode),/Invalid native readiness failure/)
})
