import ts from 'typescript'

const printer = ts.createPrinter({ removeComments: true })

function contracts(text) {
  const source = ts.createSourceFile('playwright.config.ts', text, ts.ScriptTarget.Latest, true)
  const suites = new Map()
  const projects = new Map()
  const spreads = []
  let foundSuites = false
  let foundProjects = false
  const print = node => printer.printNode(ts.EmitHint.Unspecified, node, source)
  function registrations(array, target) {
    while (ts.isAsExpression(array) || ts.isSatisfiesExpression(array)) array = array.expression
    if (!ts.isArrayLiteralExpression(array)) throw new Error('Project registrations must be an array')
    for (const entry of array.elements) {
      if (ts.isSpreadElement(entry)) { spreads.push(print(entry)); continue }
      if (!ts.isObjectLiteralExpression(entry)) throw new Error('Project registration is not an object')
      const name = entry.properties.find(property => ts.isPropertyAssignment(property) && property.name.getText(source) === 'name')?.initializer
      if (!name || !ts.isStringLiteral(name) || target.has(name.text)) throw new Error('Project registration needs a unique literal name')
      target.set(name.text, print(entry))
    }
  }
  const transformed = ts.transform(source, [context => {
    const visit = node => {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'SUITES') {
        foundSuites = true
        registrations(node.initializer, suites)
        return ts.factory.updateVariableDeclaration(node, node.name, node.exclamationToken, node.type, ts.factory.createArrayLiteralExpression())
      }
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'projects') {
        foundProjects = true
        registrations(node.initializer, projects)
        return ts.factory.updatePropertyAssignment(node, node.name, ts.factory.createArrayLiteralExpression())
      }
      return ts.visitEachChild(node, visit, context)
    }
    return node => ts.visitNode(node, visit)
  }])
  try {
    if (!foundSuites || !foundProjects) throw new Error('Missing invariant registration lists')
    return { suites, projects, shared: printer.printFile(transformed.transformed[0]), spreads: spreads.join('\n') }
  } finally { transformed.dispose() }
}

export function configurationImpact(before, after) {
  try {
    const old = contracts(before)
    const next = contracts(after)
    const changed = (left, right) => [...new Set([...left.keys(), ...right.keys()])].filter(name => left.get(name) !== right.get(name)).sort()
    return {
      allBrowsers: old.shared !== next.shared || old.spreads !== next.spreads,
      suites: changed(old.suites, next.suites),
      projects: changed(old.projects, next.projects),
    }
  } catch (error) {
    // Unknown configuration shapes cannot safely narrow shared browser coverage.
    return { allBrowsers: true, suites: [], projects: [], reason: error.message }
  }
}
