import {readFile,writeFile,rm,rename} from 'node:fs/promises'
import {writeFileSync,renameSync,rmSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {inspect} from 'node:util'
import {constants} from 'node:os'
import {join} from 'node:path'

const readinessReasons={
  'driver-exit':{stage:'driver-readiness',message:'Native UI driver exited before readiness'},
  'driver-timeout':{stage:'driver-readiness',message:'Native UI driver readiness expired'},
  'account-readiness':{stage:'account-readiness',message:'Native readiness deadline: account UI'},
}

export function readinessFailure(reasonCode) {
  if(!Object.hasOwn(readinessReasons,reasonCode))throw new Error('Invalid native readiness failure')
  const error=new Error(readinessReasons[reasonCode].message)
  error.readinessReason=reasonCode
  return error
}

export async function windowsResourceAction(action,diagnostic,operation) {
  try {return await operation()}
  catch(cause) {
    const error=new Error(`Windows resource ${action} failed`,{cause})
    error.resourceAction=action
    try {
      const details=JSON.parse(await readFile(diagnostic,'utf8'))
      if(details.action!==action||!Array.isArray(details.errors)||!details.errors.length)throw new Error('Invalid resource diagnostic')
      error.nativeErrors=details.errors.map(item=>{
        if(typeof item.type!=='string'||!/^[A-Za-z0-9_.+`]+$/.test(item.type)||!Number.isInteger(item.hresult))throw new Error('Invalid native exception')
        const value={type:item.type,hresult:item.hresult}
        // Only this script-owned exception contains public text; native exception messages can contain private values.
        if(item.type==='ProofResourceFailure') {
          if(typeof item.message==='string')value.message=item.message
          if(item.msi!==undefined) {
            const {productCode,productState}=item.msi??{}
            if(!Number.isInteger(productState)||productState< -2147483648||productState>2147483647)throw new Error('Invalid MSI diagnostic')
            const validCode=typeof productCode==='string'&&/^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i.test(productCode)
            // A missing/invalid identity can explain INVALIDARG; retain its numeric state without exporting arbitrary text.
            value.msi={productCode:validCode?productCode:null,productState}
          }
        }
        return value
      })
      error.diagnostic='recorded'
    } catch(diagnosticError) {error.diagnostic=diagnosticError.code==='ENOENT'?'missing':'invalid'}
    throw error
  }
}

export function nativeFailure(error,depth=0) {
  if(depth>8)return {message:'Further private error nesting omitted'}
  if(!error||typeof error!=='object')return {name:'Error',message:'Native proof operation failed'}
  const value={name:error instanceof AggregateError?'AggregateError':'Error'}
  if(error.resourceAction) {
    value.message='Windows resource action failed'
    value.action=error.resourceAction
    value.diagnostic=error.diagnostic
    if(error.nativeErrors)value.nativeErrors=error.nativeErrors
  } else if(error.proofProcess) {
    value.message='Owned proof process failed'
    value.exitCode=error.exitCode
    if(typeof error.signal==='string'&&Object.hasOwn(constants.signals,error.signal))value.signal=error.signal
    value.spawnFailed=error.spawnFailed
    value.inputFailed=error.inputFailed
    if(error.errorCode)value.code=error.errorCode
  } else {
    value.message='Native proof operation failed'
    if(Number.isInteger(error.status))value.exitCode=error.status
  }
  const reason=Object.hasOwn(readinessReasons,error.readinessReason)&&readinessReasons[error.readinessReason]
  if(reason)Object.assign(value,reason,{reasonCode:error.readinessReason})
  if(error.readinessReason==='driver-exit'&&['config-invalid','exchange-failed','runner-exited-before-start','runner-never-bootstrapped','runner-connection-timeout','automation-mode-timeout','ui-testing-initialization','unclassified','log-unavailable'].includes(error.driverDiagnostic))value.driverDiagnostic=error.driverDiagnostic
  if(error.restorationIncomplete===true)value.restorationIncomplete=true
  if(error instanceof AggregateError)value.errors=error.errors.map(item=>nativeFailure(item,depth+1))
  if(error.cause)value.cause=nativeFailure(error.cause,depth+1)
  return value
}

function restorationIncomplete(error,seen=new Set()) {
  if(!error||typeof error!=='object'||seen.has(error))return false
  seen.add(error)
  return error.restorationIncomplete===true||restorationIncomplete(error.cause,seen)||(error instanceof AggregateError&&error.errors.some(item=>restorationIncomplete(item,seen)))
}

export function setupRollbackFailure(error,rollbackErrors) {
  const failure=new AggregateError([error,...rollbackErrors],'Native setup failed')
  failure.restorationIncomplete=rollbackErrors.length>0||restorationIncomplete(error)
  return failure
}

async function persist(evidence,outcome) {
  const temporary=join(evidence,`.native-results-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary,JSON.stringify(outcome,null,2)+'\n',{flag:'wx',mode:0o600})
    await rename(temporary,join(evidence,'native-results.json'))
  } finally {await rm(temporary,{force:true})}
}

export async function writeNativeResult(evidence,root,outcome,{discard=false,remove=rm}={}) {
  await persist(evidence,{...outcome,result:'incomplete',...(discard?{cleanup:'pending'}:{})})
  if(!discard)return
  try {await remove(root,{recursive:true})}
  catch(error) {
    outcome.cleanup='failed'
    outcome.result='incomplete'
    outcome.cleanupErrors=[...(outcome.cleanupErrors??[]),nativeFailure(error)]
    try {await persist(evidence,outcome)}
    catch(writeError) {throw new AggregateError([error,writeError],'Native result finalization failed')}
    throw error
  }
  await persist(evidence,outcome)
}

export function cleanupCommandRecorder(evidence,outcome,record,errors=[]) {
  return command=>{
    try {
      if(!/^[a-z0-9-]+$/.test(command))throw new Error('Invalid cleanup command label')
      const startedAt=new Date().toISOString()
      outcome.cleanupCommand=command
      outcome.cleanupCommandStartedAt=startedAt
      const temporary=join(evidence,`.native-results-${randomUUID()}.tmp`)
      try {
        try {
          writeFileSync(temporary,JSON.stringify({...outcome,result:'incomplete',cleanup:'pending'},null,2)+'\n',{flag:'wx',mode:0o600})
          renameSync(temporary,join(evidence,'native-results.json'))
        } finally {rmSync(temporary,{force:true})}
      } catch(error) {errors.push(error)}
      record({event:'native-cleanup-command-start',command,startedAt})
    } catch(error) {errors.push(error)}
  }
}

export async function runNativeProof({evidence,root,outcome,record,work,cleanup,cleanupErrors=[]}) {
  let failure,failed=false
  const errors=cleanupErrors
  const clean=async action=>{try {await action()}catch(error){errors.push(error)}}
  try {await work()}
  catch(error) {
    failure=error
    failed=true
    const details=nativeFailure(error)
    outcome.reason=details.message
    outcome.failure=details
    await clean(()=>writeFile(join(root,'controller-error-private.log'),inspect(error,{depth:8,customInspect:false,getters:false}),{flag:'wx',mode:0o600}))
    await clean(()=>record({event:'native-proof-stopped',reason:details.message,failure:details}))
  }
  if(restorationIncomplete(failure))errors.push(failure)
  outcome.cleanup='pending'
  await clean(()=>writeNativeResult(evidence,root,outcome))
  for(const [index,action] of cleanup.entries()) {
    outcome.cleanupAction=index
    delete outcome.cleanupCommand
    delete outcome.cleanupCommandStartedAt
    await clean(()=>writeNativeResult(evidence,root,outcome))
    await clean(action)
  }
  delete outcome.cleanupAction
  delete outcome.cleanupCommand
  delete outcome.cleanupCommandStartedAt
  outcome.cleanup=errors.length?'failed':'complete'
  outcome.result=failed||errors.length?'incomplete':'disposable-functional-pass'
  if(errors.length)outcome.cleanupErrors=errors.map(error=>nativeFailure(error))
  await clean(()=>writeNativeResult(evidence,root,outcome,{discard:!errors.length}))
  return !failed&&!errors.length
}
