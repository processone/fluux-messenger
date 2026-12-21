import type { Plugin } from 'vite'

const completions = [
  {
    dependency: 'middleware',
    before: '    next()\n      .then((reply) => reply && entity.send(reply))',
    after: '    return next()\n      .then((reply) => reply && entity.send(reply))',
  },
  {
    dependency: 'resource-binding',
    before: '    await bind(entity, iqCaller, resource);\n    next();',
    // Await the downstream chain without changing the bind handler's result.
    after: '    await bind(entity, iqCaller, resource);\n    await next();',
  },
]

export function xmppMiddlewareCompletion() {
  let development = false
  const optimizer = {
    name: 'xmpp-middleware-completion',
    transform(source, id) {
      if (!development) return
      const path = id.replaceAll('\\', '/')
      const completion = completions.find(({ dependency }) => path.endsWith(`/node_modules/@xmpp/${dependency}/index.js`))
      if (!completion) return
      const { dependency, before, after } = completion
      const offset = source.indexOf(before)
      if (offset === -1 || offset !== source.lastIndexOf(before)) {
        this.error(`Recheck the development completion fix for @xmpp/${dependency}: expected one xmpp.js 0.14.0 call site.`)
      }
      return source.replace(before, after)
    },
  } satisfies Plugin

  const build = {
    ...optimizer,
    configResolved() {
      // Vite may load NODE_ENV=development from a mode's dotenv file after evaluating the config.
      development = process.env.NODE_ENV === 'development'
    },
  } satisfies Plugin

  return { build, optimizer }
}
