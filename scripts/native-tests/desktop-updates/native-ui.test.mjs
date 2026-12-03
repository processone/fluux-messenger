import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {nativeUI} from './native-ui.mjs'
import {nativeFailure} from './native-result.mjs'

test('Only an account deadline issues one read-only diagnostic state command, without replaying an action',async()=>{
  for(const reasonCode of [undefined,'account-readiness']) {
    const commands=[],ui=nativeUI({issue:async command=>{commands.push(command);return {running:true}}},{timeout:0})
    await assert.rejects(ui.until(async()=>false,Boolean,'account UI',reasonCode),error=>{
      if(reasonCode)assert.equal(nativeFailure(error).reasonCode,reasonCode)
      return true
    })
    assert.deepEqual(commands,reasonCode?[{op:'state',diagnostics:true}]:[])
  }
})

test('A successful account readiness observation never requests diagnostic state',async()=>{
  const commands=[],ui=nativeUI({issue:async command=>{commands.push(command);return {running:true}}},{timeout:0})
  await ui.until(async()=>true,Boolean,'account UI','account-readiness')
  assert.deepEqual(commands,[])
})

test('A failed diagnostic observation preserves the original account deadline and its cause without retry',async t=>{
  const root=await mkdtemp(join(tmpdir(),'fluux-state-diagnostic-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const commands=[],ui=nativeUI({issue:async command=>{commands.push(command);return readFile(join(root,'missing-native-state'))}},{timeout:0})
  await assert.rejects(ui.until(async()=>false,Boolean,'account UI','account-readiness'),error=>{
    assert.ok(error.cause)
    assert.equal(error.cause.code,'ENOENT')
    assert.equal(nativeFailure(error).reasonCode,'account-readiness')
    assert.equal(nativeFailure(error).stage,'account-readiness')
    return true
  })
  assert.deepEqual(commands,[{op:'state',diagnostics:true}])
})
