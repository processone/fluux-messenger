import { xml } from '@xmpp/client'
import { describe, expect, it } from 'vitest'
import { legacyBody, legacyContent } from './legacyMedia'

const url = 'https://upload.example.org/document.bin?ticket=123'
const uri = `aesgcm://upload.example.org/document.bin?ticket=123#${'ab'.repeat(44)}`
const oob = (value: string) => xml('x', { xmlns: 'jabber:x:oob' }, xml('url', {}, value))
const body = (value: string) => xml('body', {}, value)

describe('XEP-0454 legacy media', () => {
  it('sends just the URI, even when the SDK includes a separate thumbnail and file metadata', () => {
    const file = oob(uri)
    file.append(xml('thumbnail', { xmlns: 'urn:xmpp:thumbs:1', uri: 'https://upload.example.org/thumb' }))
    const metadata = xml('file', { xmlns: 'urn:xmpp:file:metadata:0' }, xml('name', {}, 'private.pdf'))
    expect(legacyBody([body(url), file, metadata])).toBe(uri)
  })

  it('does not silently drop a caption, correction, or second attachment', () => {
    expect(legacyBody([body('Agenda\n' + url), oob(uri)])).toBeUndefined()
    expect(legacyBody([body(url), oob(uri), xml('replace', { xmlns: 'urn:xmpp:message-correct:0' })])).toBeUndefined()
    expect(legacyBody([body(url), oob(uri), oob(uri)])).toBeUndefined()
    expect(legacyBody([body(url), oob(url)])).toBeUndefined()
    expect(legacyBody([body(url), oob(uri.slice(0, -1))])).toBeUndefined()
  })

  it.each(['', '\ndata:image/jpeg;base64,/9j/2Q=='])('receives a URI with optional JPEG preview %s', suffix => {
    const [display, file] = legacyContent(uri + suffix)
    expect(display.text()).toBe(url)
    expect(file.is('x', 'jabber:x:oob')).toBe(true)
    expect(file.getChildText('url')).toBe(uri)
  })

  it.each([url, uri.slice(0, -1), uri.slice(0, -1) + 'z', 'see ' + uri, uri + '\ncaption',
    uri + '\ndata:image/jpeg;base64,/9j/2Q==\nextra', uri.replace('upload', 'user@upload'),
    uri.replace('document', 'a document'), uri.replace('upload.example.org', '')])(
    'does not promote other text to a downloadable attachment (%#)', text => {
      const content = legacyContent(text)
      expect(content).toHaveLength(1)
      expect(content[0].text()).toBe(text)
    },
  )
})
