import assert from 'node:assert/strict'
import {spawn,execFileSync} from 'node:child_process'
import {readFileSync,existsSync,writeFileSync} from 'node:fs'
import {once} from 'node:events'
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {cleanupCommandRecorder,runNativeProof} from './native-result.mjs'
import {restoreMacTrust} from './hosted-resources.mjs'
import {createHostedMacKeychain} from './mac-keychain.mjs'

test('The chosen cleanup investigation checkpoints the command before a restoration process can hang',async t=>{
  const evidence=await mkdtemp(join(tmpdir(),'fluux-cleanup-'))
  t.after(()=>rm(evidence,{recursive:true,force:true}))
  const outcome={result:'incomplete',cleanup:'pending',cleanupAction:4},events=[]
  const record=cleanupCommandRecorder(evidence,outcome,event=>events.push(event))
  let child
  t.after(()=>{if(child?.exitCode===null&&child.signalCode===null)child.kill('SIGKILL')})
  let ready
  const started=new Promise(resolve=>{ready=resolve})
  const restoring=restoreMacTrust({record,authority:'/disposable-proof/authority.pem',fingerprint:'ABCD',system:'/Library/Keychains/System.keychain',hasCertificate:()=>false,
    run:async()=>{
      child=spawn(process.execPath,['-e',"process.stdout.write('ready');process.stdin.resume()"],{stdio:['pipe','pipe','ignore']})
      const exited=once(child,'exit')
      await once(child.stdout,'data')
      ready()
      await exited
    },
  })
  await started
  try {
    const checkpoint=JSON.parse(await readFile(join(evidence,'native-results.json'),'utf8'))
    assert.equal(checkpoint.cleanup,'pending')
    assert.equal(checkpoint.cleanupAction,4)
    assert.equal(checkpoint.cleanupCommand,'security-remove-trusted-cert')
    assert.match(checkpoint.cleanupCommandStartedAt,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    assert.deepEqual(events,[{event:'native-cleanup-command-start',command:'security-remove-trusted-cert',startedAt:checkpoint.cleanupCommandStartedAt}])
  } finally {child.kill('SIGKILL');await restoring}
})

test('The chosen cleanup investigation checkpoints each keychain restoration operation before it executes',async t=>{
  const evidence=await mkdtemp(join(tmpdir(),'fluux-keychain-'))
  t.after(()=>rm(evidence,{recursive:true,force:true}))
  const original=join(evidence,'login.keychain-db'),observed=[]
  let list=[original],defaultKeychain=original,closing=false
  const execute=line=>{
    const args=[...line.matchAll(/"(?:\\.|[^"\\])*"/g)].map(match=>JSON.parse(match[0]))
    if(closing)observed.push(JSON.parse(readFileSync(join(evidence,'native-results.json'),'utf8')).cleanupCommand)
    if(line.startsWith('list-keychains')) {
      if(line.includes(' -s ')){list=args;return ''}
      return list.map(value=>JSON.stringify(value)).join('\n')
    }
    if(line.startsWith('default-keychain')) {
      if(line.includes(' -s ')){defaultKeychain=args[0];return ''}
      return JSON.stringify(defaultKeychain)
    }
    return ''
  }
  const keychain=createHostedMacKeychain(evidence,execute)
  const record=cleanupCommandRecorder(evidence,{result:'incomplete',cleanup:'pending',cleanupAction:4},()=>{})
  closing=true
  keychain.close(record)
  assert.deepEqual(observed,['keychain-restore-default','keychain-restore-search-list','keychain-check-search-list','keychain-check-default','keychain-delete'])
})

test('The chosen cleanup investigation checkpoints certificate lookup and deletion separately',async t=>{
  const evidence=await mkdtemp(join(tmpdir(),'fluux-trust-'))
  t.after(()=>rm(evidence,{recursive:true,force:true}))
  const marker=join(evidence,'disposable-certificate'),observed=[]
  writeFileSync(marker,'temporary certificate')
  const record=cleanupCommandRecorder(evidence,{result:'incomplete',cleanup:'pending',cleanupAction:4},()=>{})
  const checkpoint=()=>JSON.parse(readFileSync(join(evidence,'native-results.json'),'utf8')).cleanupCommand
  await restoreMacTrust({record,authority:marker,fingerprint:'ABCD',system:'/Library/Keychains/System.keychain',
    hasCertificate:()=>{observed.push(checkpoint());return existsSync(marker)},
    run:async(_program,args)=>{
      observed.push(checkpoint())
      if(args[2]==='delete-certificate')execFileSync(process.execPath,['-e',"require('node:fs').unlinkSync(process.argv[1])",marker])
    },
  })
  assert.deepEqual(observed,['security-remove-trusted-cert','security-find-certificate','security-delete-certificate','security-find-certificate-after-delete'])
  assert.equal(existsSync(marker),false)
})


test('The chosen cleanup investigation does not attribute a later action to an earlier command',async t=>{
  const base=await mkdtemp(join(tmpdir(),'fluux-cleanup-actions-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const evidence=join(base,'evidence'),root=join(base,'private')
  await mkdir(evidence);await mkdir(root)
  const outcome={result:'incomplete',cleanup:'pending'},record=()=>{}
  const recordCommand=cleanupCommandRecorder(evidence,outcome,record)
  let later
  const complete=await runNativeProof({evidence,root,outcome,record,work:async()=>{},cleanup:[
    async()=>recordCommand('security-remove-trusted-cert'),
    async()=>{later=JSON.parse(await readFile(join(evidence,'native-results.json'),'utf8'))},
  ]})
  assert.equal(complete,true)
  assert.equal(later.cleanupAction,1)
  assert.equal(Object.hasOwn(later,'cleanupCommand'),false)
  assert.equal(Object.hasOwn(later,'cleanupCommandStartedAt'),false)
  const final=JSON.parse(await readFile(join(evidence,'native-results.json'),'utf8'))
  assert.equal(final.cleanup,'complete')
  assert.equal(Object.hasOwn(final,'cleanupCommand'),false)
})

for(const failure of ['result checkpoint','journal'])test(`Review finding: ${failure} write failure cannot prevent restoration`,async t=>{
  const base=await mkdtemp(join(tmpdir(),'fluux-cleanup-failure-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const evidence=join(base,'evidence'),root=join(base,'private'),marker=join(base,'restored')
  await mkdir(evidence);await mkdir(root)
  const outcome={result:'incomplete',cleanup:'pending'},cleanupErrors=[],journal=[]
  const record=()=>{}
  const recorderEvidence=failure==='result checkpoint'?join(base,'not-a-directory'):evidence
  if(failure==='result checkpoint')writeFileSync(recorderEvidence,'not a directory')
  const recordCommand=cleanupCommandRecorder(recorderEvidence,outcome,event=>{
    if(failure==='journal')throw new Error('Journal is unavailable')
    journal.push(event)
  },cleanupErrors)
  const complete=await runNativeProof({evidence,root,outcome,record,cleanupErrors,work:async()=>{},cleanup:[async()=>{
    recordCommand('security-remove-trusted-cert')
    execFileSync(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],'restored')",marker])
  }]})
  assert.equal(complete,false)
  assert.equal(await readFile(marker,'utf8'),'restored')
  const result=JSON.parse(await readFile(join(evidence,'native-results.json'),'utf8'))
  assert.equal(result.cleanup,'failed')
  assert.equal(result.result,'incomplete')
  assert.equal(result.cleanupErrors.length,1)
  if(failure==='result checkpoint')assert.equal(journal[0].command,'security-remove-trusted-cert')
})
