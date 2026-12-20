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

beforeEach(() => setSessionPassphrase('plugin-contract-test-only'))
afterEach(() => clearSessionPassphrase())

describeEncryptionPluginContract('Web OpenPGP', () => ({
  create: () => new WebOpenPGPPlugin(),
  interactiveMethods: [],
  fingerprintComparison: true,
  selfSealing: true,
  attachmentEligibility: 'probe',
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
    fingerprintComparison: true,
    selfSealing: true,
    attachmentEligibility: 'probe',
  }
})

describeEncryptionPluginContract('OMEMO', () => ({
  create: () => new OmemoPlugin(),
  interactiveMethods: [],
  fingerprintComparison: true,
  attachmentEligibility: 'direct-check',
}))
