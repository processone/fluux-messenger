import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {EventEmitter, once} from 'node:events'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {connect} from 'node:tls'
import test from 'node:test'

// Intent: the Windows minimum journey must restore its fixture and release handshake holds before compliant recovery.
test('fixture controls repeat without retiring the TLS listener', {skip: process.platform !== 'linux', timeout: 30000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'fluux-fixture-signals-'))
  let fixture, exited, socket
  t.after(async () => {
    socket?.destroy()
    if (fixture && fixture.exitCode === null && fixture.signalCode === null) fixture.kill('SIGTERM')
    if (exited) await exited
    await rm(directory, {recursive: true, force: true})
  })
  const certificate = join(directory, 'certificate.pem')
  const key = join(directory, 'key.pem')
  const binary = join(directory, 'fixture')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=xmpp.fixture.test', '-addext', 'subjectAltName=DNS:xmpp.fixture.test', '-keyout', key, '-out', certificate], {stdio: 'pipe', timeout: 10000})
  execFileSync('cc', ['-std=c17', '-Wall', '-Wextra', '-Werror', '-o', binary, fileURLToPath(new URL('./fixture.c', import.meta.url)), '-lssl', '-lcrypto'], {stdio: 'pipe', timeout: 10000})
  const events = new EventEmitter()
  fixture = spawn(binary, [certificate, key, '1.3', 'X25519', 'tls', '0', 'xmpp.fixture.test'], {stdio: ['ignore', 'pipe', 'pipe']})
  exited = once(fixture, 'exit')
  fixture.stderr.resume()
  createInterface({input: fixture.stdout}).on('line', line => {
    const event = JSON.parse(line)
    events.emit(event.event, event)
  })
  const next = event => Promise.race([
    once(events, event, {signal: AbortSignal.timeout(5000)}).then(([value]) => value),
    exited.then(([code, signal]) => {throw new Error(`Fixture exited before ${event}: ${code ?? signal}`)}),
  ])
  const ready = await next('listening')
  const control = async (signal, event) => {
    const acknowledgement = next(event)
    const sent = fixture.kill(signal)
    await acknowledgement
    assert.equal(sent, true)
  }
  await control('SIGUSR2', 'hybrid-restored')
  await control('SIGUSR2', 'hybrid-restored')
  for (let round = 0; round < 2; round++) {
    await control('SIGURG', 'hold-on')
    await control('SIGURG', 'hold-off')
  }
  socket = connect({host: '127.0.0.1', port: ready.port, servername: 'xmpp.fixture.test', ca: await readFile(certificate), minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', signal: t.signal})
  await once(socket, 'secureConnect')
  assert.equal(socket.authorized, true)
  assert.equal(fixture.exitCode, null)
})
