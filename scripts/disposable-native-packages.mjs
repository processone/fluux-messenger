import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync,readdirSync,copyFileSync,mkdirSync} from 'node:fs'
import {join,basename} from 'node:path'

export function disposableMacRequirement(identifier) {
  if(!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(identifier))throw new Error('Invalid candidate application identifier')
  return `=designated => identifier "${identifier}"`
}

export function collectDisposablePackages({bundle,output,version,identifier,signer,env,platform=process.platform}) {
  mkdirSync(output,{recursive:true})
  const artifacts=[]
  for(const family of platform==='win32'?['msi','nsis']:['macos']) {
    const directory=join(bundle,family)
    for(const name of readdirSync(directory).filter(name=>/\.(app\.tar\.gz|msi|exe)$/.test(name))) {
      const artifact=join(directory,name)
      let marketingVersion
      if(platform==='darwin') {
        const applications=readdirSync(directory,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&entry.name.endsWith('.app'))
        if(applications.length!==1)throw new Error('Expected exactly one disposable Mac application')
        const application=join(directory,applications[0].name)
        // Default ad-hoc requirements change with each binary and would prompt for the fixture keychain after every upgrade.
        execFileSync('codesign',['--force','--sign','-','--preserve-metadata=entitlements,flags','--requirements',disposableMacRequirement(identifier),application],{stdio:'pipe'})
        execFileSync('codesign',['--verify','--deep','--strict',application],{stdio:'pipe'})
        marketingVersion=execFileSync('/usr/bin/plutil',['-extract','CFBundleShortVersionString','raw','-o','-',join(application,'Contents','Info.plist')],{encoding:'utf8'}).trim()
        execFileSync('tar',['-czf',artifact,'-C',directory,applications[0].name],{stdio:'pipe'})
      }
      // Full semantic identity must authenticate the numeric installer version's payload.
      execFileSync(process.execPath,[signer,artifact],{env:{...env,RELEASE_TAG:`v${version}`},stdio:'inherit'})
      for(const file of [artifact,`${artifact}.sig`])copyFileSync(file,join(output,basename(file)))
      artifacts.push({name,sha256:createHash('sha256').update(readFileSync(artifact)).digest('hex'),...(marketingVersion?{marketingVersion}:{})})
    }
  }
  if(artifacts.length!==(platform==='win32'?2:1))throw new Error('Incomplete disposable candidate')
  return artifacts
}
