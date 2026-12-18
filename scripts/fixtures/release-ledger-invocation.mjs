import https from 'node:https'
import { releaseFixtureFetch } from './release-ledger-provider.mjs'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { ProtectedReleaseLedger, ReleaseWriteError, sendReleaseWrite } from '../release-write-transport.mjs'

if (process.env.RELEASE_LEDGER_FIXTURE !== '1') throw new Error('Isolated ledger fixture invocation required')
const config = JSON.parse(readFileSync(process.env.RELEASE_LEDGER_FIXTURE_CONFIG ?? process.argv[2], 'utf8'))
if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Fixture port required')
const certificates = new URL('../../apps/fluux/src-tauri/nse-openpgp/tests/fixtures/', import.meta.url)
const request = https.request.bind(https)
// This child can contact only the parent's loopback provider, never the named public API.
https.request = (target, options, callback) => {
  const original = new URL(target)
  if (original.protocol !== 'https:' || original.hostname !== 'api.github.com') throw new Error('Fixture destination refused')
  const local = new URL(`https://nse.invalid:${config.port}${original.pathname}${original.search}`)
  return request(local, { ...options, ca: readFileSync(new URL('ca.pem', certificates)),
    lookup: (_hostname, options, done) => options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4) }, callback)
}
if (config.releaseCommand === true) {
  const enrollmentUrl = new URL('../release-ledger-enrollment.json', import.meta.url).href
  const policyUrl = new URL('../android-release-policy.json', import.meta.url).href
  registerHooks({ load(url, context, next) {
    if (url === enrollmentUrl) return { format: 'json', source: JSON.stringify(config.enrollment), shortCircuit: true }
    if (url === policyUrl) {
      const policy = JSON.parse(readFileSync(new URL(policyUrl), 'utf8'))
      return {format:'json', source:JSON.stringify({...policy, tagRulesetId:config.tagRulesetId}), shortCircuit:true}
    }
    return next(url, context)
  } })
  globalThis.fetch = releaseFixtureFetch
} else {
try {
  const journal = new ProtectedReleaseLedger({ enrollment: config.enrollment, scope: config.scope, token: config.token,
    workflow: config.workflow })
  if (config.readOwned === true) {
    globalThis.fetch = releaseFixtureFetch
    const { githubClient } = await import('../release-production.mjs')
    const client = githubClient(config.token, config.enrollment.repository, { journal, scope: config.scope })
    const release = await client.ownedRelease()
    console.log(JSON.stringify({ complete: true, releaseId: release?.id }))
  } else if (config.inspect === true) {
    console.log(JSON.stringify({ complete: true, state: await journal.inspect() }))
  } else {
    await sendReleaseWrite({ repository: config.enrollment.repository,
      url: `https://api.github.com/repos/${config.enrollment.repository}/releases`, method: 'POST',
      body: Buffer.from(config.body, 'base64'), token: config.token, journal,
      verifyResponse({ status, body }) {
        if (status !== 201 || body?.tag_name !== config.scope.tag || body.draft !== true) throw new ReleaseWriteError('fixture-release-response-invalid')
        return { kind: 'release', id: body.id }
      } })
    console.log(JSON.stringify({ complete: true }))
  }
} catch (error) {
  console.log(JSON.stringify({ complete: false, code: error instanceof ReleaseWriteError ? error.code : 'fixture-invocation-failed' }))
  process.exitCode = 1
}

}
