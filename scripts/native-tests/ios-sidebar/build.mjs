import { writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { buildIosSimulatorArchive } from '../../../apps/fluux/scripts/ios-simulator-archive.mjs'

const [pairing, archiveReading] = process.argv.slice(2)
if (!pairing || !archiveReading || ![pairing, archiveReading].every(isAbsolute)) {
  throw new Error('Pass absolute paths for the relay pairing file and the archive path reading.')
}
process.env.FLUUX_SIDEBAR_PAIRING_FILE = pairing
process.env.CODE_SIGNING_ALLOWED = 'NO'
const { app } = buildIosSimulatorArchive({
  demo: true,
  demoBuildCommand: 'FLUUX_E2E_BUILD=1 npm run build && node ../../scripts/native-tests/ios-sidebar/instrument-demo.mjs',
})
writeFileSync(archiveReading, app, { flag: 'wx' })
