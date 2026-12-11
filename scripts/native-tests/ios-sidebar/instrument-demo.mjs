import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'

// The observer is only installed into the simulator regression's demo output.
const entry = 'dist/demo.html'
const html = readFileSync(entry, 'utf8')
if (!html.includes('</head>')) throw new Error('Cannot instrument the demo entry')
copyFileSync(new URL('./trace.js', import.meta.url), 'dist/sidebar-touch-trace.js')
writeFileSync(entry, html.replace('</head>', '<script src="./sidebar-touch-trace.js"></script></head>'))
