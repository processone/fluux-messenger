import { isAbsolute } from 'node:path'
import { buildIosSimulatorArchive } from '../../../apps/fluux/scripts/ios-simulator-archive.mjs'

const [pairing] = process.argv.slice(2)
if (!pairing || !isAbsolute(pairing)) throw new Error('Pass an absolute path for the disposable relay pairing file.')
process.env.FLUUX_SIDEBAR_PAIRING_FILE = pairing
process.env.CODE_SIGNING_ALLOWED = 'NO'
buildIosSimulatorArchive({
  demo: true,
  demoBuildCommand: 'FLUUX_E2E_BUILD=1 npm run build && node ../../scripts/native-tests/ios-sidebar/instrument-demo.mjs',
})
