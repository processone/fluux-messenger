import {readFileSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {lookup} from 'node:dns/promises'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {setupRollbackFailure} from './native-result.mjs'

export async function installHostedFeedMapping(recordRollback=()=>{}) {
  if(process.env.GITHUB_ACTIONS!=='true'||process.env.RUNNER_ENVIRONMENT!=='github-hosted'||!['darwin','win32'].includes(process.platform))throw new Error('Fixed-feed interception requires a disposable hosted runner')
  for(const name of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'])if(process.env[name])throw new Error('A proxy prevents isolated fixed-feed qualification')
  const names=['github.com','raw.githubusercontent.com']
  const file=process.platform==='darwin'?'/etc/hosts':join(process.env.SystemRoot,'System32','drivers','etc','hosts')
  const original=readFileSync(file)
  for(const line of original.toString('utf8').split(/\r?\n/)) {
    const fields=line.split('#')[0].trim().split(/\s+/).slice(1)
    if(fields.some(field=>names.includes(field.toLowerCase())))throw new Error('A fixed feed already has a host mapping')
  }
  const owner=randomUUID(),newline=process.platform==='win32'?'\r\n':'\n'
  const changed=Buffer.concat([original,Buffer.from(`${newline}# Disposable Fluux updater proof ${owner}${newline}127.0.0.1 ${names.join(' ')}${newline}`)])
  const flush=(record=()=>{})=>{
    record('flush-host-cache')
    return process.platform==='darwin'
    ?execFileSync('/usr/bin/dscacheutil',['-flushcache'],{stdio:'pipe'})
    :execFileSync('ipconfig.exe',['/flushdns'],{stdio:'pipe'})
  }
  const write=(bytes,record=()=>{})=>{
    if(process.platform==='darwin'){record('restore-host-mapping');execFileSync('sudo',['-n','tee',file],{input:bytes,stdio:['pipe','ignore','pipe']})}
    else writeFileSync(file,bytes)
    if(!readFileSync(file).equals(bytes))throw new Error('Host mapping write did not apply exactly')
    flush(record)
  }
  let closed=false
  const close=(record=()=>{})=>{
    if(closed)return
    if(!readFileSync(file).equals(changed))throw new Error('Host mappings changed outside this fixture; refuse to overwrite them')
    write(original,record)
    closed=true
  }
  try {
    write(changed)
    for(const name of names) {
      const addresses=await lookup(name,{all:true})
      if(addresses.length===0||addresses.some(value=>value.address!=='127.0.0.1'))throw new Error('Fixed feed did not resolve exclusively to the local fixture')
    }
    return {close}
  } catch(error) {
    const errors=[]
    try {
      const current=readFileSync(file)
      if(current.equals(changed))close(recordRollback)
      else if(!current.equals(original))throw new Error('Host mapping changed unexpectedly')
    } catch(cleanup) {errors.push(cleanup)}
    throw setupRollbackFailure(error,errors)
  }
}
