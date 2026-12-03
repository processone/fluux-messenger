import {readFile,writeFile,rm} from 'node:fs/promises'
import {join} from 'node:path'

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
        if(item.type==='ProofResourceFailure'&&typeof item.message==='string')value.message=item.message
        return value
      })
      error.diagnostic='recorded'
    } catch(diagnosticError) {error.diagnostic=diagnosticError.code==='ENOENT'?'missing':'invalid'}
    throw error
  }
}

export function nativeFailure(error,depth=0) {
  if(depth>8)return {message:'Further private error nesting omitted'}
  const value={name:error instanceof AggregateError?'AggregateError':'Error'}
  if(error.resourceAction) {
    value.message=error.message
    value.action=error.resourceAction
    value.diagnostic=error.diagnostic
    if(error.nativeErrors)value.nativeErrors=error.nativeErrors
  } else if(error.proofProcess) {
    value.message=error.message
    value.exitCode=error.exitCode
    value.spawnFailed=error.spawnFailed
    value.inputFailed=error.inputFailed
    if(error.errorCode)value.code=error.errorCode
  } else value.message=error instanceof AggregateError||depth===0?error.message:'Private cause retained in staging'
  if(error instanceof AggregateError)value.errors=error.errors.map(item=>nativeFailure(item,depth+1))
  if(error.cause)value.cause=nativeFailure(error.cause,depth+1)
  return value
}

export async function writeNativeResult(evidence,root,outcome,{discard=false}={}) {
  const write=()=>writeFile(join(evidence,'native-results.json'),JSON.stringify(outcome,null,2)+'\n',{mode:0o600})
  await write()
  if(discard)try {await rm(root,{recursive:true})}
  catch(error) {
    outcome.cleanup='failed'
    outcome.result='incomplete'
    outcome.cleanupErrors=[...(outcome.cleanupErrors??[]),nativeFailure(error,1)]
    await write()
    throw error
  }
}
