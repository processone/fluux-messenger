import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {collectDisposablePackages,disposableMacRequirement} from './disposable-native-packages.mjs'
import {compareVersions} from './update-channel-contract.mjs'

export function buildLegacyCandidate({root,scratch,commit,bridgeVersion,overlay,output,env,publicKey,identifier}) {
  if(!/^[a-f0-9]{40}$/.test(commit))throw new Error('Legacy qualification requires an exact source commit')
  const source=execFileSync('git',['rev-parse',`${commit}^{commit}`],{cwd:root,encoding:'utf8'}).trim()
  if(source!==commit)throw new Error('Legacy source did not resolve exactly')
  const directory=join(scratch,'legacy-source'),archive=join(scratch,'legacy-source.tar')
  mkdirSync(directory)
  try {
    execFileSync('git',['archive','--format=tar',`--output=${archive}`,commit],{cwd:root,stdio:'pipe'})
    execFileSync('tar',['-xf',archive,'-C',directory],{stdio:'pipe'})
    rmSync(archive)
    const configuration=JSON.parse(readFileSync(join(directory,'apps/fluux/src-tauri/tauri.conf.json'),'utf8'))
    if(configuration.identifier!==identifier||!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(configuration.version))throw new Error('Legacy fixture must be the same application and a numeric Stable release')
    if(compareVersions(configuration.version,bridgeVersion)>=0)throw new Error('The bridge must exceed the legacy Stable fixture')
    const npm=args=>process.platform==='win32'
      ?execFileSync('cmd.exe',['/d','/s','/c',`npm.cmd ${args.join(' ')}`],{cwd:directory,stdio:'inherit'})
      :execFileSync('npm',args,{cwd:directory,stdio:'inherit'})
    npm(['ci'])
    npm(['run','build:sdk'])
    const bundle=resolve(root,'apps/fluux/src-tauri/target/release/bundle')
    rmSync(bundle,{recursive:true,force:true})
    // Share dependency compilation, not a dependency install: the released source keeps its own lockfile and workspace links.
    execFileSync(process.execPath,[join(directory,'node_modules/@tauri-apps/cli/tauri.js'),'build','--config',overlay,'--bundles',process.platform==='win32'?'msi,nsis':'app'],{
      cwd:join(directory,'apps/fluux'),env:{...env,CARGO_TARGET_DIR:resolve(root,'apps/fluux/src-tauri/target')},stdio:'inherit',
    })
    const destination=join(output,`legacy-${configuration.version}`)
    const artifacts=collectDisposablePackages({bundle,output:destination,version:configuration.version,identifier,signer:resolve(root,'scripts/sign-desktop-updater.mjs'),env})
    writeFileSync(join(destination,'provenance.json'),JSON.stringify({fixture:'recompiled-legacy-source',source,version:configuration.version,packageVersion:configuration.version,platform:process.platform,arch:process.arch,signing:'Disposable updater key; shared ad-hoc macOS requirement or unsigned Windows, not the published production binary',codeSigningRequirement:process.platform==='darwin'?disposableMacRequirement(identifier):null,signingPublicKeySha256:createHash('sha256').update(publicKey).digest('hex'),artifacts},null,2)+'\n')
  } finally {
    rmSync(archive,{force:true})
    rmSync(directory,{recursive:true,force:true})
  }
}
