import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile,readdir,lstat} from 'node:fs/promises'
import {join,basename} from 'node:path'
import {verifyUpdaterSignature} from '../../update-channel-contract.mjs'

export async function candidateCatalog(directory,{head,platform=process.platform,arch=process.arch}) {
  const publicKey=(await readFile(join(directory,'updater-public-key.txt'),'utf8')).trim()
  const keyHash=createHash('sha256').update(publicKey).digest('hex')
  const target=platform==='win32'?'windows-x86_64':`darwin-${arch==='arm64'?'aarch64':'x86_64'}`
  const result=[]
  for(const entry of await readdir(directory,{withFileTypes:true})) {
    if(!entry.isDirectory())continue
    const folder=join(directory,entry.name)
    const provenance=JSON.parse(await readFile(join(folder,'provenance.json'),'utf8'))
    assert.equal(provenance.platform,platform)
    assert.equal(provenance.arch,arch)
    assert.equal(provenance.signingPublicKeySha256,keyHash)
    if(provenance.fixture!=='recompiled-legacy-source')assert.equal(provenance.source,head)
    for(const artifact of provenance.artifacts) {
      if(platform==='darwin')assert.equal(artifact.marketingVersion,provenance.packageVersion)
      if(basename(artifact.name)!==artifact.name||/[\\/\0]/.test(artifact.name))throw new Error('Artifact name escapes its candidate folder')
      const file=join(folder,artifact.name),metadata=await lstat(file)
      assert.ok(metadata.isFile()&&!metadata.isSymbolicLink()&&metadata.size>0)
      const bytes=await readFile(file)
      assert.equal(createHash('sha256').update(bytes).digest('hex'),artifact.sha256)
      const signature=(await readFile(`${file}.sig`,'utf8')).trim()
      verifyUpdaterSignature(bytes,signature,publicKey,provenance.version)
      const family=artifact.name.endsWith('.msi')?'msi':artifact.name.endsWith('.exe')?'nsis':'macos'
      const extension=family==='macos'?'app.tar.gz':family==='msi'?'msi':'exe'
      const name=`Fluux-Messenger_${provenance.version}_${target}.${extension}`
      result.push({version:provenance.version,target,file,signature,family,legacy:provenance.fixture==='recompiled-legacy-source',provenance,urlPath:`/processone/fluux-messenger/releases/download/v${provenance.version}/${name}`})
    }
  }
  if(result.length===0)throw new Error('No verified candidates')
  return result
}
