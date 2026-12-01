/**
 * Intent: a warning from the compiled message list reports the time of the update
 * that logged it, never the time since an earlier render (bug: a ~300 ms update
 * was reported as tens of seconds when the row count had not changed).
 *
 * Vitest does not run the React Compiler, and the fault exists only in its output,
 * so this compiles the hook and a caller shaped like MessageList the way the app
 * build does, then runs them. The clock, the frame callback, the rows and the
 * document's focus are stand-ins: `hasFocus()` is forced to true, so this says
 * nothing about how real browser focus behaves.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import * as React from 'react'
import * as compilerRuntime from 'react/compiler-runtime'
import * as jsxRuntime from 'react/jsx-runtime'
import { createRoot, type Root } from 'react-dom/client'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as renderCostProbe from '@/utils/renderCostProbe'
import { reactCompilerOptions } from '../../scripts/reactCompilerOptions'

// Neither package ships type declarations here.
const requireUntyped = createRequire(import.meta.url)
const { transformSync } = requireUntyped('@babel/core') as {
  transformSync: (source: string, options: object) => { code: string }
}
const compiler = requireUntyped('babel-plugin-react-compiler')

function compile(source: string, filename: string): string {
  const compiled = transformSync(source, {
    filename,
    configFile: false,
    babelrc: false,
    parserOpts: { plugins: filename.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'] },
    plugins: [[compiler, reactCompilerOptions]],
  })
  return ts.transpileModule(compiled.code, {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
}

function evaluate<T>(code: string, modules: Record<string, unknown>): T {
  const exports = {}
  const load = (id: string) => {
    if (!(id in modules)) throw new Error(`unexpected import: ${id}`)
    return modules[id]
  }
  new Function('exports', 'require', code)(exports, load)
  return exports as T
}

// The probe call is MessageList's own: its context closure reads only the row
// count and conversation, which is what lets the compiler reuse it.
const callerSource = `
import { useRenderCostProbe } from '@/hooks/useRenderCostProbe'
import { Row } from './Row'
export function MessageList({ messages, conversationId }: { messages: { cost: number }[]; conversationId: string }) {
  useRenderCostProbe('MessageList', () => \`rows=\${messages.length}, conversation=\${conversationId}\`)
  return <ul>{messages.map((message, index) => <Row key={index} cost={message.cost} />)}</ul>
}
`

describe('useRenderCostProbe, compiled', () => {
  let now: number
  let frames: FrameRequestCallback[]
  let warn: ReturnType<typeof vi.spyOn>
  let root: Root
  let render: (updateCostMs: number) => void

  beforeEach(() => {
    now = 1_000
    frames = []
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    // The probe discards samples from an unfocused window.
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const common = { react: React, 'react/compiler-runtime': compilerRuntime, 'react/jsx-runtime': jsxRuntime }
    const hook = evaluate(
      compile(readFileSync(resolve(__dirname, 'useRenderCostProbe.ts'), 'utf8'), 'useRenderCostProbe.ts'),
      { ...common, '@/utils/renderCostProbe': renderCostProbe },
    )
    const callerCode = compile(callerSource, 'MessageList.tsx')
    // Without the compiler's memoization the fault cannot show, and this would pass vacuously.
    expect(callerCode).toContain('react/compiler-runtime')
    // A child's render is where a slow update spends its time on the fake clock.
    const Row = ({ cost }: { cost: number }) => {
      now += cost
      return null
    }
    const { MessageList } = evaluate<{ MessageList: React.FC<{ messages: { cost: number }[]; conversationId: string }> }>(
      callerCode,
      { ...common, '@/hooks/useRenderCostProbe': hook, './Row': { Row } },
    )

    root = createRoot(document.createElement('div'))
    render = (updateCostMs) => {
      // A new array of the same 100 rows: an update that leaves the row count alone.
      const messages = Array.from({ length: 100 }, (_, index) => ({ cost: index === 0 ? updateCostMs : 0 }))
      React.act(() => root.render(React.createElement(MessageList, { messages, conversationId: 'made-up' })))
      frames.splice(0).forEach((callback) => callback(now))
    }
    render(0)
  })

  afterEach(() => {
    React.act(() => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('reports a slow update after idle time with that update’s duration alone', () => {
    now += 41_000
    render(300)

    expect(warn.mock.calls).toEqual([
      ['[RenderCostProbe] MessageList render cost ~300ms (react=300ms, layoutPaint=0ms, rows=100, conversation=made-up)'],
    ])
  })

  it('stays quiet for a fast update after idle time', () => {
    now += 41_000
    render(0)

    expect(warn).not.toHaveBeenCalled()
  })
})
