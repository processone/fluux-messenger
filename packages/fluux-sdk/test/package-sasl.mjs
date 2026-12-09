import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Install the distributable outside the monorepo: its dependency patches and
// workspace links must not supply authentication behavior to the consumer.
const sdk = fileURLToPath(new URL('..', import.meta.url))
const consumer = mkdtempSync(join(tmpdir(), 'fluux-sdk-consumer-'))
const npmCli = process.env.npm_execpath
assert.ok(npmCli, 'Run with npm run test:package after building the SDK')
const env = { ...process.env }
// npm forwards its workspace allow-list as a CLI-only setting to lifecycle
// scripts; a separate consumer uses its own installation policy.
delete env.npm_config_allow_scripts
const npm = (args, cwd) => execFileSync(process.execPath, [npmCli, ...args], { cwd, env, encoding: 'utf8' })
try {
  const packed = JSON.parse(npm(['pack', '--json', '--pack-destination', consumer], sdk))
  const filename = (Array.isArray(packed) ? packed[0] : Object.values(packed)[0]).filename
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', join(consumer, filename)], consumer)
  const manifest = JSON.parse(readFileSync(join(consumer, 'node_modules/@fluux/sdk/package.json'), 'utf8'))
  assert.equal(manifest.name, '@fluux/sdk')
  writeFileSync(join(consumer, 'check.mjs'), `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { createHmac, pbkdf2Sync } from 'node:crypto';
    import { xml } from '@xmpp/client';
    const SASL2 = 'urn:xmpp:sasl:2';
    for (const sdk of [await import('@fluux/sdk/core'), createRequire(import.meta.url)('@fluux/sdk/core')]) {
      sdk.setLogSink(() => {});
      const owner = new sdk.XMPPClient();
      try {
        const xmpp = owner.connection.createXmppClient({
          jid: 'alice@example.test', password: 'secret',
        }, 'wss://example.test/ws');
        assert.equal(xmpp.options.service, 'wss://example.test/ws');
        for (const password of ['ascii', 'ô', 'Ł', 'o\\u0302', '🔑']) {
          const response = xmpp.saslFactory.create(['PLAIN']).response({ username: 'élise', password });
          assert.deepEqual(Buffer.from(btoa(response), 'base64'), Buffer.from('\\0élise\\0' + password, 'utf8'));
        }
        // A SASL2 SCRAM-SHA-1 sign-in fed through the packed client's element entry point,
        // as parsed server input is. The server-final rides in the success with inline results.
        const signIn = async (serverFinal) => {
          const client = owner.connection.createXmppClient({
            jid: 'alice@example.test', password: 'secret',
          }, 'wss://example.test/ws');
          assert.equal(client.options.service, 'wss://example.test/ws');
          const errors = [];
          let online = false;
          client.on('error', (error) => errors.push(error));
          client.on('online', () => { online = true; });
          const reply = (element) => queueMicrotask(() => client._onElement(element));
          let bare = '';
          let serverFirst = '';
          client.send = async (element) => {
            // As xmpp.js's own send reports each element it wrote.
            client.emit('send', element);
            if (element.is('authenticate', SASL2)) {
              bare = atob(element.getChildText('initial-response')).slice('n,,'.length);
              serverFirst = 'r=' + bare.split(',r=')[1] + 'server,s=' + btoa('salt') + ',i=64';
              reply(xml('challenge', { xmlns: SASL2 }, btoa(serverFirst)));
            } else if (element.is('response', SASL2)) {
              const clientFinal = atob(element.text());
              const authMessage = bare + ',' + serverFirst + ',' + clientFinal.slice(0, clientFinal.lastIndexOf(',p='));
              const serverKey = createHmac('sha1', pbkdf2Sync('secret', 'salt', 64, 20, 'sha1')).update('Server Key').digest();
              const signature = createHmac('sha1', serverKey).update(authMessage).digest('base64');
              reply(xml('success', { xmlns: SASL2 },
                xml('additional-data', {}, btoa(serverFinal(signature))),
                xml('authorization-identifier', {}, 'alice@example.test/inline'),
                xml('bound', { xmlns: 'urn:xmpp:bind:0' })));
            }
          };
          client._onElement(xml('features', { xmlns: 'http://etherx.jabber.org/streams' },
            xml('authentication', { xmlns: SASL2 }, xml('mechanism', {}, 'SCRAM-SHA-1'),
              xml('inline', {}, xml('bind', { xmlns: 'urn:xmpp:bind:0' })))));
          for (let i = 0; i < 200 && !online && errors.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
          return { online, errors, jid: client.jid?.toString() };
        };
        const right = await signIn((signature) => 'v=' + signature);
        assert.deepEqual(right.errors, []);
        assert.equal(right.online, true);
        assert.equal(right.jid, 'alice@example.test/inline');
        const wrong = await signIn(() => 'v=' + btoa('x'.repeat(20)));
        assert.equal(wrong.online, false);
        assert.equal(wrong.errors[0]?.name, 'ScramServerVerificationError');
        assert.notEqual(wrong.jid, 'alice@example.test/inline');
      } finally { owner.destroy(); }
    }
  `)
  execFileSync(process.execPath, ['check.mjs'], { cwd: consumer, stdio: 'inherit' })
  console.log('Packed SDK authenticates with UTF-8 PLAIN and checks the SCRAM server signature in ESM and CommonJS consumers')
} finally {
  rmSync(consumer, { recursive: true, force: true })
}
