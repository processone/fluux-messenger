/** Intent FLM-2287 (captain): PRIVACY.md and PRIVACY.fr.md say the same thing, and both cover Android and Google Play. */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const docs = resolve(__dirname, '../../../../docs')
const english = readFileSync(resolve(docs, 'PRIVACY.md'), 'utf8')
const french = readFileSync(resolve(docs, 'PRIVACY.fr.md'), 'utf8')

const headings = (text: string) => text.split('\n').filter(line => /^## /.test(line))
const mailtos = (text: string) => [...new Set([...text.matchAll(/mailto:([^)]+)\)/g)].map(m => m[1]))].sort()

describe('privacy policies', () => {
  it('have the same number of sections', () => {
    expect(headings(french)).toHaveLength(headings(english).length)
  })

  it('give the same privacy contact and nothing else', () => {
    expect(mailtos(english)).toEqual(['privacy@process-one.net'])
    expect(mailtos(french)).toEqual(['privacy@process-one.net'])
  })

  it('cover the Android app distributed through Google Play', () => {
    expect(english).toMatch(/## Android and Google Play/)
    expect(french).toMatch(/## Android et Google Play/)
    expect(english).toMatch(/Firebase/)
    expect(french).toMatch(/Firebase/)
  })

  it('link to each other', () => {
    expect(english).toContain('(PRIVACY.fr.md)')
    expect(french).toContain('(PRIVACY.md)')
  })
})
