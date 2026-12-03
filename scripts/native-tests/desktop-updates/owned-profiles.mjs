import {mkdir,readdir,readFile,writeFile,lstat,rm} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {homedir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {setupRollbackFailure} from './native-result.mjs'

const exists=async path=>{try{return await lstat(path)}catch(error){if(error.code==='ENOENT')return null;throw error}}

export async function createHostedProfiles() {
  if(process.env.GITHUB_ACTIONS!=='true'||process.env.RUNNER_ENVIRONMENT!=='github-hosted'||!['darwin','win32'].includes(process.platform))throw new Error('Production-identity fixture profiles require a disposable hosted Mac or Windows runner')
  const identifier='net.processone.fluux',legacy='com.processone.fluux'
  const home=homedir()
  let directories,files,conflicts
  if(process.platform==='darwin') {
    const library=join(home,'Library')
    const families=['Application Support','Caches','WebKit','HTTPStorages','Logs']
    directories=families.map(family=>join(library,family,identifier))
    directories.push(join(library,'Saved Application State',`${identifier}.savedState`))
    files=[join(library,'Preferences',`${identifier}.plist`)]
    conflicts=[...families.map(family=>join(library,family,legacy)),join(library,'Preferences',`${legacy}.plist`)]
  } else {
    if(!process.env.APPDATA||!process.env.LOCALAPPDATA)throw new Error('Missing standard Windows application-data folders')
    directories=[join(process.env.APPDATA,identifier),join(process.env.LOCALAPPDATA,identifier)]
    files=[]
    conflicts=[join(process.env.APPDATA,legacy),join(process.env.LOCALAPPDATA,legacy)]
  }
  return claimOwnedProfiles({directories,files,conflicts})
}

export async function claimOwnedProfiles({directories,files=[],conflicts=[]}) {
  if(directories.length===0)throw new Error('A fixture requires an owned profile directory')
  for(const path of [...directories,...files,...conflicts])if(await exists(path))throw new Error('An existing application profile prevents disposable qualification')
  const marker='.fluux-updater-proof-owner',owner=randomUUID(),created=[]
  try {
    for(const directory of directories) {
      await mkdir(dirname(directory),{recursive:true})
      await mkdir(directory)
      created.push(directory)
      await writeFile(join(directory,marker),owner,{flag:'wx',mode:0o600})
    }
  } catch(error) {
    const errors=[]
    for(const directory of created.reverse())try {await rm(directory,{recursive:true,force:true})}catch(cleanup){errors.push(cleanup)}
    if(errors.length)throw setupRollbackFailure(error,errors)
    throw error
  }
  let closed=false
  const verify=async(recreateMissing=false)=>{
    if(closed)throw new Error('Fixture profiles are already closed')
    for(const directory of directories) {
      const metadata=await exists(directory)
      if(!metadata) {
        if(recreateMissing) {
          await mkdir(directory,{recursive:true})
          await writeFile(join(directory,marker),owner,{flag:'wx',mode:0o600})
        }
        continue
      }
      if(!metadata.isDirectory()||metadata.isSymbolicLink())throw new Error('Fixture profile ownership changed; refuse cleanup')
      const ownership=await lstat(join(directory,marker))
      if(!ownership.isFile()||ownership.isSymbolicLink()||await readFile(join(directory,marker),'utf8')!==owner)throw new Error('Fixture profile ownership changed; refuse cleanup')
    }
    for(const path of files) {
      const metadata=await exists(path)
      if(metadata&&(!metadata.isFile()||metadata.isSymbolicLink()))throw new Error('Fixture preference file ownership changed')
    }
  }
  return {
    config:directories[0],
    async resetWhileStopped(isStopped) {
      if(await isStopped()!==true)throw new Error('Stop all owned app processes before resetting a fixture profile')
      await verify(true)
      for(const directory of directories)for(const entry of await readdir(directory))if(entry!==marker)await rm(join(directory,entry),{recursive:true,force:true})
      for(const path of files)await rm(path,{force:true})
    },
    async close(isStopped) {
      if(closed)return
      if(await isStopped()!==true)throw new Error('Stop all owned app processes before removing a fixture profile')
      await verify()
      for(const path of [...directories,...files])await rm(path,{recursive:true,force:true})
      closed=true
    },
  }
}
