import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,writeFile,readdir,rm,symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {claimOwnedProfiles} from './owned-profiles.mjs'

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'fluux-proof-profile-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  return {root,directories:[join(root,'Library','Application Support','net.processone.fluux'),join(root,'Library','Caches','net.processone.fluux')]}
}

test('Native fixture setup refuses an existing application profile without changing its history',async t=>{
  const paths=await fixture(t),history=join(paths.directories[0],'history.json')
  await mkdir(paths.directories[0],{recursive:true})
  await writeFile(history,JSON.stringify({body:'Retain the existing conversation'}))
  await assert.rejects(claimOwnedProfiles(paths))
  assert.deepEqual(JSON.parse(await readFile(history,'utf8')),{body:'Retain the existing conversation'})
})

test('Native fixture profiles cannot be reset while the app still runs',async t=>{
  const paths=await fixture(t),profile=await claimOwnedProfiles(paths),history=join(profile.config,'history.json')
  await writeFile(history,'Retain the connected conversation')
  await assert.rejects(profile.resetWhileStopped(async()=>false))
  assert.equal(await readFile(history,'utf8'),'Retain the connected conversation')
  await profile.close(async()=>true)
})

test('Native fixture cleanup refuses a changed ownership marker before deleting any history',async t=>{
  const paths=await fixture(t),profile=await claimOwnedProfiles(paths),history=join(profile.config,'history.json')
  const marker=(await readdir(profile.config)).find(name=>name.startsWith('.'))
  await writeFile(history,'Retain the other owner conversation')
  await writeFile(join(profile.config,marker),'different-owner')
  await assert.rejects(profile.resetWhileStopped(async()=>true))
  assert.equal(await readFile(history,'utf8'),'Retain the other owner conversation')
})

test('Native fixture reset reclaims a directory removed by its uninstaller without losing ownership',async t=>{
  const paths=await fixture(t),profile=await claimOwnedProfiles(paths)
  await rm(profile.config,{recursive:true})
  await profile.resetWhileStopped(async()=>true)
  await writeFile(join(profile.config,'history.json'),'New disposable conversation')
  await profile.resetWhileStopped(async()=>true)
  const entries=await readdir(profile.config)
  assert.equal(entries.length,1)
  await profile.close(async()=>true)
  await profile.close(async()=>true)
  await assert.rejects(readFile(join(profile.config,entries[0])),{code:'ENOENT'})
})

test('Native fixture cleanup refuses a replaced profile directory without following its link',async t=>{
  const paths=await fixture(t),profile=await claimOwnedProfiles(paths),borrowed=join(paths.root,'another-profile')
  await mkdir(borrowed)
  const history=join(borrowed,'history.json')
  await writeFile(history,'Retain the linked conversation')
  await rm(profile.config,{recursive:true})
  await symlink(borrowed,profile.config,process.platform==='win32'?'junction':'dir')
  await assert.rejects(profile.resetWhileStopped(async()=>true))
  assert.equal(await readFile(history,'utf8'),'Retain the linked conversation')
})
