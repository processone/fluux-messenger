import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHostedMacKeychain } from './mac-keychain.mjs'

function securityModel({ignoreIsolation=false}={}) {
  const original=['/disposable-home/Library/Keychains/login.keychain-db','/Library/Keychains/System.keychain']
  const state={list:[...original],default:original[0],created:new Set(),deleted:[],commands:[]}
  const execute=line=>{
    const command=line.split(' ')[0]
    const arguments_=[...line.matchAll(/"(?:\\.|[^"\\])*"/g)].map(match=>JSON.parse(match[0]))
    const last=arguments_.at(-1)
    state.commands.push(command)
    if(command==='list-keychains') {
      if(line.includes(' -s ')) { if(!ignoreIsolation || arguments_.length!==1) state.list=arguments_; return '' }
      return state.list.map(path=>JSON.stringify(path)).join('\n')
    }
    if(command==='default-keychain') {
      if(line.includes(' -s ')) { state.default=last; return '' }
      return JSON.stringify(state.default)
    }
    if(command==='create-keychain') state.created.add(last)
    if(command==='delete-keychain') {
      assert.deepEqual(state.list,original,'Restore the original search list before deleting the fixture keychain')
      assert.equal(state.default,original[0],'Restore the original default before deleting the fixture keychain')
      assert.ok(state.created.has(last));state.created.delete(last);state.deleted.push(last)
    }
    return ''
  }
  return {state,execute,original}
}

test('Native launch isolation changes both persistent keychain settings and restores them before deleting only its keychain',()=>{
  const model=securityModel()
  const keychain=createHostedMacKeychain('/disposable-proof',model.execute)
  assert.deepEqual(model.state.list,[keychain.path])
  assert.equal(model.state.default,keychain.path)
  assert.ok(model.state.created.has(keychain.path))
  keychain.close()
  keychain.close()
  assert.deepEqual(model.state.list,model.original)
  assert.equal(model.state.default,model.original[0])
  assert.deepEqual(model.state.deleted,[keychain.path])
  assert.equal(model.state.created.size,0)
})

test('Native launch isolation fails closed when the effective search list still includes the previous keychains',()=>{
  const model=securityModel({ignoreIsolation:true})
  assert.throws(()=>createHostedMacKeychain('/disposable-proof',model.execute),/isolation was not applied/)
  assert.deepEqual(model.state.list,model.original)
  assert.equal(model.state.default,model.original[0])
  assert.equal(model.state.created.size,0)
  assert.equal(model.state.deleted.length,1)
})
