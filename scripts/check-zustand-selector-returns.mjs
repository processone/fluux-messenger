import { readFileSync } from 'node:fs'
import ts from 'typescript'

function unwrap(expression) {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
    ts.isTypeAssertionExpression(expression) || ts.isSatisfiesExpression(expression) ||
    ts.isNonNullExpression(expression)) {
    expression = expression.expression
  }
  return expression
}

function returnsFreshValue(expression) {
  const value = unwrap(expression)
  // Conditions and nested call arguments are evaluated, not returned.
  if (ts.isConditionalExpression(value)) {
    return returnsFreshValue(value.whenTrue) || returnsFreshValue(value.whenFalse)
  }
  if (ts.isBinaryExpression(value)) {
    switch (value.operatorToken.kind) {
      case ts.SyntaxKind.BarBarToken:
      case ts.SyntaxKind.QuestionQuestionToken:
        return returnsFreshValue(value.left) || returnsFreshValue(value.right)
      case ts.SyntaxKind.AmpersandAmpersandToken:
        // A fresh object or function is truthy, so it cannot short-circuit &&.
        return returnsFreshValue(value.right)
    }
  }
  return ts.isArrowFunction(value) || ts.isFunctionExpression(value) ||
    ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) || ts.isNewExpression(value)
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
      const selector = unwrap(node.arguments[0])
      if (ts.isArrowFunction(selector) && returnsFreshValue(selector.body)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
        console.error(`${file}:${line + 1}: Zustand selector can create a new return value on each read.`)
        process.exitCode = 1
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(source)
}
