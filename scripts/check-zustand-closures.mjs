import { readFileSync } from 'node:fs'
import ts from 'typescript'

function unparenthesize(expression) {
  while (ts.isParenthesizedExpression(expression)) expression = expression.expression
  return expression
}

function isStoreHook(expression) {
  const name = ts.isPropertyAccessExpression(expression) ? expression.name : expression
  return ts.isIdentifier(name) && /^use\w+Store$/.test(name.text)
}

const files = ts.sys.readDirectory('.', ['.ts', '.tsx'], ['**/node_modules/**', '**/*.test.*'], ['apps/**/*', 'packages/**/*'])
for (const file of files) {
  const text = readFileSync(file, 'utf8')
  if (!/\buse\w+Store\b/.test(text)) continue
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)

  function visit(node) {
    if (ts.isCallExpression(node) && isStoreHook(node.expression) && node.arguments.length) {
      const selector = unparenthesize(node.arguments[0])
      // A callback inside a selector, such as the predicate to some(), is not its return value.
      if (ts.isArrowFunction(selector) && ts.isArrowFunction(unparenthesize(selector.body))) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
        console.error(`${file}:${line + 1}: Zustand selector returns a new closure on each read.`)
        process.exitCode = 1
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(source)
}
