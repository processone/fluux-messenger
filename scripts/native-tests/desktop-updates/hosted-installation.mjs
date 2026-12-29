import assert from 'node:assert/strict'
import {mkdir,readdir,rm,cp,lstat,readFile,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {hostedCommand,requireHostedDesktop} from './hosted-command.mjs'

export async function hostedInstallation(root,record) {
  requireHostedDesktop()
  const directory=join(root,'installed'),application=process.platform==='darwin'?join(directory,'Fluux Messenger.app'):join(directory,'fluux.exe')
  await mkdir(directory)
  const marker=join(root,'installation-owner'),owner=randomUUID()
  await writeFile(marker,owner,{flag:'wx',mode:0o600})
  let sequence=0,macExecutable
  const verify=async()=>{
    const metadata=await lstat(directory)
    if(!metadata.isDirectory()||metadata.isSymbolicLink()||await readFile(marker,'utf8')!==owner)throw new Error('Installation ownership changed')
  }
  const run=(program,args)=>hostedCommand(program,args,{log:join(root,`installation-${++sequence}-private.log`)})
  const windows=async (mode,recordCleanup=()=>{})=>{
    const config=join(root,'stop-config.json')
    await writeFile(config,JSON.stringify({application}),{mode:0o600})
    recordCleanup(mode==='-CleanupOnly'?'windows-stop-fixture':'windows-verify-fixture-stopped')
    await run('powershell.exe',['-NoProfile','-NonInteractive','-File',resolve('scripts/native-tests/desktop-updates/windows-ui.ps1'),'-Configuration',config,mode])
  }
  const macPids=async(recordCleanup=()=>{})=>{
    let metadata
    try{metadata=await lstat(application)}catch(error){if(error.code!=='ENOENT')throw error}
    if(metadata) {
      if(!metadata.isDirectory()||metadata.isSymbolicLink())throw new Error('Installed bundle ownership changed')
      recordCleanup('fixture-read-executable')
      const binary=execFileSync('/usr/bin/plutil',['-extract','CFBundleExecutable','raw','-o','-',join(application,'Contents','Info.plist')],{encoding:'utf8'}).trim()
      if(!/^[A-Za-z0-9 _.-]+$/.test(binary)||binary==='.'||binary==='..')throw new Error('Invalid installed executable')
      macExecutable=join(application,'Contents','MacOS',binary)
    }
    if(!macExecutable)return []
    recordCleanup('fixture-list-processes')
    return execFileSync('/bin/ps',['-axo','pid=,comm='],{encoding:'utf8'}).split('\n').flatMap(row=>{
      const match=/^\s*(\d+)\s+(.+)$/.exec(row)
      return match?.[2]===macExecutable?[Number(match[1])]:[]
    })
  }
  const isStopped=async(recordCleanup=()=>{})=>{
    await verify()
    if(process.platform==='win32'){await windows('-VerifyStopped',recordCleanup);return true}
    return (await macPids(recordCleanup)).length===0
  }
  const stop=async(recordCleanup=()=>{})=>{
    await verify()
    if(process.platform==='win32')await windows('-CleanupOnly',recordCleanup)
    else for(const pid of await macPids(recordCleanup)) {
      recordCleanup('fixture-check-process')
      const current=execFileSync('/bin/ps',['-p',String(pid),'-o','comm='],{encoding:'utf8'}).trim()
      if(current!==macExecutable)throw new Error('Owned app process identity changed')
      process.kill(pid,'SIGKILL')
    }
    const deadline=performance.now()+10_000
    while(!await isStopped(recordCleanup)) {
      if(performance.now()>=deadline)throw new Error('Owned app did not stop')
      await delay(100)
    }
  }
  return {
    application,stop,isStopped,
    async install(candidate) {
      await verify();await stop()
      if(process.platform==='darwin') {
        const stage=join(root,`extract-${++sequence}`)
        await mkdir(stage)
        try {
          await run('/usr/bin/tar',['-xzf',candidate.file,'-C',stage])
          const applications=(await readdir(stage,{withFileTypes:true})).filter(entry=>entry.isDirectory()&&entry.name.endsWith('.app'))
          if(applications.length!==1||applications[0].name!=='Fluux Messenger.app')throw new Error('Unexpected candidate application')
          await rm(application,{recursive:true,force:true})
          await cp(join(stage,applications[0].name),application,{recursive:true,verbatimSymlinks:true})
          await run('/usr/bin/codesign',['--verify','--deep','--strict',application])
          const actual=execFileSync('/usr/bin/plutil',['-extract','CFBundleShortVersionString','raw','-o','-',join(application,'Contents','Info.plist')],{encoding:'utf8'}).trim()
          assert.equal(actual,candidate.provenance.packageVersion)
          record({event:'native-package-identity',version:candidate.version,packageVersion:actual})
        } finally {await rm(stage,{recursive:true,force:true})}
      } else if(candidate.family==='msi')await run('msiexec.exe',['/i',candidate.file,'/qn','/norestart',`INSTALLDIR=${directory}`])
      else if(candidate.family==='nsis')await run(candidate.file,['/S',`/D=${directory}`])
      else throw new Error('Unsupported installer family')
      const metadata=await lstat(application)
      if(metadata.isSymbolicLink()||(process.platform==='win32'?!metadata.isFile():!metadata.isDirectory()))throw new Error('The exact installed application is missing')
    },
    async close(recordCleanup=()=>{}){await stop(recordCleanup);await verify();await rm(directory,{recursive:true});await rm(marker)},
  }
}
