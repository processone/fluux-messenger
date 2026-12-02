import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export function createDisposableSigner() {
  const directory=mkdtempSync(join(tmpdir(),'fluux-updater-signer-'))
  const key=join(directory,'disposable.key')
  const cli=resolve('node_modules/@tauri-apps/cli/tauri.js')
  const environment={...process.env,TAURI_SIGNING_PRIVATE_KEY_PATH:key,TAURI_SIGNING_PRIVATE_KEY_PASSWORD:''}
  delete environment.TAURI_SIGNING_PRIVATE_KEY
  const run=args=>{
    try { execFileSync(process.execPath,[cli,'signer',...args],{env:environment,stdio:'pipe'}) }
    catch (error) { throw new Error(`Disposable updater signer failed with status ${error.status}`) }
  }
  const cache=new Map()
  try {
    run(['generate','--ci','--password','','--write-keys',key])
    const publicKey=readFileSync(`${key}.pub`,'utf8').trim()
    return {publicKey,sign(bytes,version) {
      const id=`${version}-${createHash('sha256').update(bytes).digest('hex')}`
      if (cache.has(id)) return cache.get(id)
      const file=join(directory,`${cache.size}.app.tar.gz`)
      writeFileSync(file,bytes)
      run(['sign','--app-version',version,file])
      const signature=readFileSync(`${file}.sig`,'utf8').trim()
      cache.set(id,signature)
      return signature
    },close() { rmSync(directory,{recursive:true,force:true}) }}
  } catch (error) { rmSync(directory,{recursive:true,force:true}); throw error }
}
