import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'

const actual=childProcess.execFileSync
const installs=new Map()
let previousTargetDirectory
Object.defineProperty(process,'platform',{value:'darwin'})
childProcess.execFileSync=(program,args,options)=>{
  if (program===process.execPath && args[1]==='build') {
    const root=resolve(options.cwd,'../..')
    const overlay=JSON.parse(readFileSync(args[args.indexOf('--config')+1],'utf8'))
    const configuration=JSON.parse(readFileSync(join(root,'apps/fluux/src-tauri/tauri.conf.json'),'utf8'))
    const cargo=JSON.parse(actual('cargo',['read-manifest','--manifest-path',join(root,'apps/fluux/src-tauri/Cargo.toml')],{encoding:'utf8'}))
    const targetDirectory=options.env?.CARGO_TARGET_DIR||join(root,'apps/fluux/src-tauri/target')
    const previousTargetPresent=previousTargetDirectory ? existsSync(previousTargetDirectory):null
    previousTargetDirectory=targetDirectory
    const directory=join(targetDirectory,'release/bundle/macos')
    const application=join(directory,'Fluux_Messenger.app')
    mkdirSync(application,{recursive:true})
    const consumer=join(application,'consumer.json')
    writeFileSync(consumer,JSON.stringify({cargoVersion:cargo.version,configuration,publicKey:overlay.plugins.updater.pubkey,hardenedRuntime:overlay.bundle.macOS.hardenedRuntime,installationCommands:installs.get(root)||[],targetDirectory,previousTargetPresent}))
    actual('tar',['-czf',join(directory,'Fluux_Messenger.app.tar.gz'),'-C',directory,'Fluux_Messenger.app'],{stdio:'pipe'})
    return Buffer.alloc(0)
  }
  if(program==='codesign') {
    if(args.includes('--requirements')) {
      const consumer=join(args.at(-1),'consumer.json')
      const state=JSON.parse(readFileSync(consumer,'utf8'))
      state.codeSigningRequirement=args[args.indexOf('--requirements')+1]
      writeFileSync(consumer,JSON.stringify(state))
    }
    return Buffer.alloc(0)
  }
  if(program==='/usr/bin/plutil') {
    const consumer=join(args.at(-1),'..','..','consumer.json')
    const state=JSON.parse(readFileSync(consumer,'utf8'))
    return `${state.configuration.version}\n`
  }
  if(program==='npm') {
    const commands=installs.get(options.cwd)||[]
    commands.push(args.join(' '));installs.set(options.cwd,commands)
    return Buffer.alloc(0)
  }
  if (program==='git' && ['rev-parse','archive'].includes(args[0])) return actual(program,args,{...options,cwd:process.env.FLUUX_PACKAGER_SOURCE})
  return actual(program,args,options)
}
syncBuiltinESMExports()
