/** Intent (captain): a reusable Google Play listing in two languages with an icon, a feature graphic and four phone screenshots each. */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const play = resolve(__dirname, '../../../../docs/store/google-play')
const text = (path: string) => readFileSync(resolve(play, path), 'utf8')
const format = (path: string) => {
  const png = readFileSync(resolve(play, path))
  return { bitDepth: png[24], colourType: png[25] }
}
const size = (path: string) => {
  const png = readFileSync(resolve(play, path))
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

describe.each(['en-US', 'fr-FR'])('Play listing %s', (locale) => {
  it('stays within the Console limits', () => {
    expect(text(`listing/${locale}/title.txt`).length).toBeLessThanOrEqual(30)
    expect(text(`listing/${locale}/short-description.txt`).length).toBeLessThanOrEqual(80)
    expect(text(`listing/${locale}/full-description.txt`).length).toBeLessThanOrEqual(4000)
    expect(text(`listing/${locale}/release-notes.txt`).length).toBeLessThanOrEqual(500)
  })

  it('has a 1024 x 500 feature graphic', () => {
    expect(size(`graphics/feature-graphic-${locale}.png`)).toEqual({ width: 1024, height: 500 })
  })

  // Play rejects screenshots and feature graphics that carry an alpha channel; 24-bit RGB is PNG colour type 2.
  it('stores the feature graphic and screenshots as 24-bit RGB without alpha', () => {
    const rgb = { bitDepth: 8, colourType: 2 }
    expect(format(`graphics/feature-graphic-${locale}.png`)).toEqual(rgb)
    for (const name of ['1-conversations', '2-direct-reply', '3-room-mention', '4-attachment']) {
      expect(format(`screenshots/${locale}/${name}.png`), name).toEqual(rgb)
    }
  })

  it('has four 1080 x 1920 phone screenshots', () => {
    for (const name of ['1-conversations', '2-direct-reply', '3-room-mention', '4-attachment']) {
      expect(size(`screenshots/${locale}/${name}.png`), name).toEqual({ width: 1080, height: 1920 })
    }
  })
})

it('has a 512 x 512 icon', () => {
  expect(size('graphics/icon-512.png')).toEqual({ width: 512, height: 512 })
})

// Play Console requires the icon as a 32-bit PNG with an alpha channel (8-bit RGBA, PNG colour type 6).
it('stores the icon as 8-bit RGBA', () => {
  expect(format('graphics/icon-512.png')).toEqual({ bitDepth: 8, colourType: 6 })
})
