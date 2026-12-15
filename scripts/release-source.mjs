import { execFileSync } from 'node:child_process'

export function checkedReleaseSource(env = process.env) {
  let source
  try {
    source = execFileSync('git', ['-C', env.RELEASE_SOURCE_DIRECTORY || '.', 'rev-parse', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      // Git for Windows accepts /dev/null, but rejects Node's Win32 device path for global config.
      env: { PATH: env.PATH, ...(env.SystemRoot ? { SystemRoot: env.SystemRoot } : {}),
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' },
    }).trim()
  } catch { throw new Error('Release source unavailable') }
  if (!/^[a-f0-9]{40}$/.test(source)) throw new Error('Release source unavailable')
  return source
}
