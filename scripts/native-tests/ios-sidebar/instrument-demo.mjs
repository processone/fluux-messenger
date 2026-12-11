import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

// The observer is only installed into the simulator regression's demo output.
const entry = 'dist/demo.html'
const html = readFileSync(entry, 'utf8')
if (!html.includes('</head>')) throw new Error('Cannot instrument the demo entry')
const pairing = randomBytes(32).toString('hex')
writeFileSync(process.env.FLUUX_SIDEBAR_PAIRING_FILE, pairing, { mode: 0o600, flag: 'wx' })
const observer = readFileSync(new URL('./trace.js', import.meta.url), 'utf8')
writeFileSync('dist/sidebar-touch-trace.js', `const sidebarPairing = ${JSON.stringify(pairing)};\n${observer}`)
writeFileSync(entry, html.replace('</head>', '<script src="./sidebar-touch-trace.js"></script></head>'))
