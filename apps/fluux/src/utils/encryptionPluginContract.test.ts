// @vitest-environment node
// The OMEMO test transport uses the adapter's ambient XMPP declarations.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="../../../../packages/omemo-plugin/src/xmpp.d.ts" />
import { afterEach, beforeEach } from 'vitest'
import { clearSessionPassphrase, setSessionPassphrase } from '@fluux/openpgp-plugin'
import { WebOpenPGPPlugin } from '@fluux/openpgp-plugin/web'
import { SequoiaPgpPlugin } from '../../../../packages/openpgp-plugin/src/SequoiaPgpPlugin'
import { makeFakeRust } from '../../../../packages/openpgp-plugin/src/testing/sequoiaTestKit'
import { OmemoPlugin } from '../../../../packages/omemo-plugin/src/OmemoPlugin'
import { describeEncryptionPluginContract } from './testing/encryptionPluginContract'

beforeEach(() => {
  // Each test starts a new PEP network for the same JIDs. A withdrawal
  // observed on one network must not carry over to the next fixture.
  localStorage.clear()
  setSessionPassphrase('plugin-contract-test-only')
})
afterEach(() => clearSessionPassphrase())

describeEncryptionPluginContract('Web OpenPGP', () => ({
  create: () => new WebOpenPGPPlugin(),
  interactiveMethods: [],
  retiredMethodIds: ['fingerprint'],
  ownFingerprint: true,
  peerIdentityTrust: true,
  selfSealing: true,
  attachmentEligibility: 'probe',
  probeVerification: true,
}))

describeEncryptionPluginContract('Sequoia', () => {
  const { invoke } = makeFakeRust()
  const unexpectedDialog = async (): Promise<never> => { throw new Error('Conformance requires no file dialog') }
  return {
    create: () => new SequoiaPgpPlugin({
      invoke,
      macosDesktop: false,
      fileIO: { saveFile: unexpectedDialog, pickFile: unexpectedDialog },
    }),
    interactiveMethods: [],
    retiredMethodIds: ['fingerprint'],
    ownFingerprint: true,
    peerIdentityTrust: true,
    selfSealing: true,
    attachmentEligibility: 'probe',
    probeVerification: true,
  }
})

describeEncryptionPluginContract('OMEMO', () => ({
  create: () => new OmemoPlugin(),
  interactiveMethods: [],
  retiredMethodIds: ['fingerprint-compare'],
  ownFingerprint: true,
  peerIdentityTrust: true,
  attachmentEligibility: 'direct-check',
}))
