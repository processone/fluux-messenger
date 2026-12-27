import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export function startPeer(name: string, root: string) {
  if (!['gajim', 'dino', 'oldmemo'].includes(name)) throw new Error('Unsupported rotation peer')
  const linux = name !== 'oldmemo'
  // Send the driver and public certificate over stdin. The guest has no
  // workspace mount and the reverse tunnel binds only to its loopback.
  const child = linux
    ? spawn('ssh', ['-F', join(homedir(), '.lima/fluux-rotation/ssh.config'), '-S', 'none',
      '-o', 'ExitOnForwardFailure=yes', '-R', '127.0.0.1:5222:127.0.0.1:45282', 'lima-fluux-rotation',
      "dbus-run-session -- xvfb-run -a python3 -u -c 'import base64; exec(base64.b64decode(input()))' " + name],
    { stdio: ['pipe', 'pipe', 'inherit'] })
    : spawn(process.env.OMEMO_INTEROP_PYTHON ?? 'python3', ['-Bu', fileURLToPath(new URL('./oldmemoPeer.py', import.meta.url)), root],
      { stdio: ['pipe', 'pipe', 'inherit'] })
  if (linux) {
    child.stdin.write(readFileSync(new URL('./linuxPeer.py', import.meta.url)).toString('base64') + '\n')
    child.stdin.write(readFileSync(join(root, 'cert.pem')).toString('base64') + '\n')
  }
  let failure: Error | undefined
  child.on('error', error => { failure = error })
  child.stdin.on('error', error => { failure = error })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return {
    async command(...args: string[]) {
      child.stdin.write(args.join(' ') + '\n')
      const timer = setTimeout(() => child.kill(), 60_000)
      try {
        for (;;) {
          const line = await lines.next()
          if (line.value === 'ok') return
          if (line.done) break
        }
        if (failure) throw failure
        throw new Error(`${name} driver failed during ${args.length === 2 ? 'reply' : 'startup or first send'}`)
      } finally { clearTimeout(timer) }
    },
    close() { child.stdin.end() },
  }
}
