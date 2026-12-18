// Intent: after the journey, the servers' own logs agree with what the window showed: credentials reached a server only after the
// certificate was trusted, and nothing reached the servers that must be refused. Usage: node verify.mjs EVIDENCE_DIR
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkProsodyLog } from './prosody-log.mjs'

const evidence = process.argv[2]
const find = (dir, name) => {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) { const found = find(path, name); if (found) return found } else if (entry === name) return path
  }
}
const resultFile = find(evidence, 'result.json')
assert.ok(resultFile, 'The journey wrote no result.json: it did not finish')
const result = JSON.parse(readFileSync(resultFile, 'utf8'))
assert.equal(result.result, 'pass')

const report = {}
for (const name of ['self', 'private', 'changed', 'renewed']) {
  report[name] = checkProsodyLog(readFileSync(join(evidence, `prosody-${name}.log`), 'utf8'), result.signedIn[name] ?? 0, name)
}

const events = readFileSync(join(evidence, 'fixture-events.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
for (const name of ['wrongName', 'expired', 'tls12']) {
  const mine = events.filter(event => event.name === name)
  assert.equal(mine.filter(event => event.event === 'secure').length, 0, `${name}: a handshake completed with a server the app must refuse`)
  assert.equal(mine.filter(event => event.event === 'data').length, 0, `${name}: bytes reached a server the app must refuse`)
  report[name] = { accepted: mine.filter(event => event.event === 'accepted').length, clientErrors: mine.filter(event => event.event === 'client-error').map(event => event.message) }
}
const dns = join(evidence, 'dns-events.jsonl')
if (existsSync(dns)) {
  const queries = readFileSync(dns, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(event => event.event === 'query')
  report.dns = { srvQueries: queries.filter(query => query.qtype === 33 && query.answered).map(query => query.qname) }
  assert.ok(report.dns.srvQueries.length >= 1, 'The app never asked the private resolver for SRV records')
}
writeFileSync(join(evidence, 'verify.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
