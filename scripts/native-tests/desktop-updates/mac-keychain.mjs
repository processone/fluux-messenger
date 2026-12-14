import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import {setupRollbackFailure} from './native-result.mjs'

const quote=value=>{
  if (/[\r\n\0]/.test(value)) throw new Error('Invalid keychain argument')
  return `"${value.replaceAll('\\','\\\\').replaceAll('"','\\"')}"`
}

export function createHostedMacKeychain(directory,execute) {
  if (!execute) {
    if (process.platform !== 'darwin' || process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') throw new Error('Keychain setup requires an approved disposable hosted Mac')
    execute=(line)=>{
      try { return execFileSync('security',['-i'],{input:`${line}\n`,encoding:'utf8',stdio:['pipe','pipe','pipe']}) }
      catch { throw new Error(`Disposable keychain command failed: ${line.split(' ')[0]}`) }
    }
  }
  const paths=output=>[...output.matchAll(/"([^"\n]+)"/g)].map(match=>match[1])
  const originalList=paths(execute('list-keychains -d user'))
  const defaults=paths(execute('default-keychain -d user'))
  if (originalList.length===0 || defaults.length!==1) throw new Error('Could not retain the hosted keychain configuration')
  const keychain=posix.join(directory,`updater-${randomUUID()}.keychain-db`)
  const password=randomUUID()
  let created=false
  let closed=false
  const close=()=>{
    if (closed) return
    const errors=[]
    for (const command of [`default-keychain -d user -s ${quote(defaults[0])}`,`list-keychains -d user -s ${originalList.map(quote).join(' ')}`]) {
      try { execute(command) } catch { errors.push('Could not restore hosted keychain settings') }
    }
    if (errors.length) throw new Error(errors.join('; '))
    if (JSON.stringify(paths(execute('list-keychains -d user')))!==JSON.stringify(originalList) || JSON.stringify(paths(execute('default-keychain -d user')))!==JSON.stringify(defaults)) throw new Error('Hosted keychain restoration was not applied')
    if (created) execute(`delete-keychain ${quote(keychain)}`)
    closed=true
  }
  try {
    execute(`create-keychain -p ${quote(password)} ${quote(keychain)}`)
    created=true
    // Both settings persist across LaunchServices relaunch; scratch HOME alone cannot isolate item lookup.
    execute(`list-keychains -d user -s ${quote(keychain)}`)
    execute(`default-keychain -d user -s ${quote(keychain)}`)
    execute(`set-keychain-settings -lut 21600 ${quote(keychain)}`)
    execute(`unlock-keychain -p ${quote(password)} ${quote(keychain)}`)
    const effectiveList=paths(execute('list-keychains -d user'))
    const effectiveDefault=paths(execute('default-keychain -d user'))
    if (effectiveList.length!==1 || effectiveList[0]!==keychain || effectiveDefault.length!==1 || effectiveDefault[0]!==keychain) throw new Error('Native keychain isolation was not applied')
    return {path:keychain,close}
  } catch (error) {
    try { close() } catch (cleanup) { throw setupRollbackFailure(error,[cleanup]) }
    throw error
  }
}
