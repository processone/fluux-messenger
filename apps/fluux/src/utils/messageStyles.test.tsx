import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getMessagePreview } from '@fluux/sdk'
import { LiveEdgeGrowthContext } from '@/components/conversation/liveEdgeGrowthContext'
import { useWrappedCodeBlocksStore } from '@/stores/wrappedCodeBlocksStore'
import { setPlatformForTesting } from '@/platform'
import { extractLinks, renderStyledMessage, renderQuotePreview } from './messageStyles'

describe('renderStyledMessage', () => {
  // Helper to render and get text content
  const renderText = (text: string) => {
    const { container } = render(<div>{renderStyledMessage(text)}</div>)
    return container
  }

  describe('plain text', () => {
    it('renders plain text without modification', () => {
      const container = renderText('Hello world')
      expect(container.textContent).toBe('Hello world')
    })

    it('renders empty string', () => {
      const container = renderText('')
      expect(container.textContent).toBe('')
    })

    it('preserves whitespace in plain text', () => {
      const container = renderText('Hello   world')
      expect(container.textContent).toBe('Hello   world')
    })
  })

  describe('bold (*text*) - XEP-0393 style', () => {
    it('renders bold text', () => {
      const container = renderText('Hello *world*')
      expect(container.querySelector('strong')).toBeTruthy()
      expect(container.querySelector('strong')?.textContent).toBe('world')
    })

    it('renders multiple bold segments', () => {
      const container = renderText('*Hello* and *world*')
      const bolds = container.querySelectorAll('strong')
      expect(bolds).toHaveLength(2)
      expect(bolds[0].textContent).toBe('Hello')
      expect(bolds[1].textContent).toBe('world')
    })

    it('does not render bold when followed by space', () => {
      const container = renderText('Hello * world*')
      expect(container.querySelector('strong')).toBeFalsy()
    })

    it('does not render bold when preceded by space', () => {
      const container = renderText('Hello *world *')
      expect(container.querySelector('strong')).toBeFalsy()
    })
  })

  describe('bold (**text**) - Markdown style', () => {
    it('renders bold text with double asterisks', () => {
      const container = renderText('Hello **world**')
      expect(container.querySelector('strong')).toBeTruthy()
      expect(container.querySelector('strong')?.textContent).toBe('world')
    })

    it('renders multiple bold segments with double asterisks', () => {
      const container = renderText('**Hello** and **world**')
      const bolds = container.querySelectorAll('strong')
      expect(bolds).toHaveLength(2)
      expect(bolds[0].textContent).toBe('Hello')
      expect(bolds[1].textContent).toBe('world')
    })

    it('renders bold at start of message', () => {
      const container = renderText('**Important:** please read')
      expect(container.querySelector('strong')?.textContent).toBe('Important:')
    })

    it('renders bold at end of message', () => {
      const container = renderText('This is **critical**')
      expect(container.querySelector('strong')?.textContent).toBe('critical')
    })

    it('renders single character bold', () => {
      const container = renderText('Press **A** to continue')
      expect(container.querySelector('strong')?.textContent).toBe('A')
    })

    it('does not render bold when followed by space', () => {
      const container = renderText('Hello ** world**')
      expect(container.querySelector('strong')).toBeFalsy()
    })

    it('does not render bold when preceded by space', () => {
      const container = renderText('Hello **world **')
      expect(container.querySelector('strong')).toBeFalsy()
    })

    it('renders mixed XEP-0393 and Markdown bold styles', () => {
      const container = renderText('*single* and **double**')
      const bolds = container.querySelectorAll('strong')
      expect(bolds).toHaveLength(2)
      expect(bolds[0].textContent).toBe('single')
      expect(bolds[1].textContent).toBe('double')
    })

    it('handles AI-style bold formatting', () => {
      // Common pattern from AI bots
      const container = renderText('**Summary:** This is the key point. **Action required:** Please review.')
      const bolds = container.querySelectorAll('strong')
      expect(bolds).toHaveLength(2)
      expect(bolds[0].textContent).toBe('Summary:')
      expect(bolds[1].textContent).toBe('Action required:')
    })
  })

  describe('italic (_text_)', () => {
    it('renders italic text', () => {
      const container = renderText('Hello _world_')
      expect(container.querySelector('em')).toBeTruthy()
      expect(container.querySelector('em')?.textContent).toBe('world')
    })

    it('renders multiple italic segments', () => {
      const container = renderText('_Hello_ and _world_')
      const italics = container.querySelectorAll('em')
      expect(italics).toHaveLength(2)
    })

    it('does not render italic for underscores inside words', () => {
      const container = renderText('Use some_variable_name in code')
      expect(container.querySelector('em')).toBeFalsy()
      expect(container.textContent).toBe('Use some_variable_name in code')
    })

    it('does not render italic for snake_case identifiers', () => {
      const container = renderText('The function_name_here is important')
      expect(container.querySelector('em')).toBeFalsy()
    })

    it('renders italic when underscores are at word boundaries', () => {
      const container = renderText('This is _important_ stuff')
      expect(container.querySelector('em')).toBeTruthy()
      expect(container.querySelector('em')?.textContent).toBe('important')
    })
  })

  describe('strikethrough (~text~)', () => {
    it('renders strikethrough text', () => {
      const container = renderText('Hello ~world~')
      expect(container.querySelector('del')).toBeTruthy()
      expect(container.querySelector('del')?.textContent).toBe('world')
    })
  })

  describe('Markdown strikethrough (~~text~~)', () => {
    it('renders strikethrough and consumes both tilde pairs', () => {
      const container = renderText('Hello ~~world~~')
      expect(container.querySelector('del')?.textContent).toBe('world')
      expect(container.textContent).toBe('Hello world')
    })

    it('renders a single-character body', () => {
      const container = renderText('Hello ~~x~~')
      expect(container.querySelector('del')?.textContent).toBe('x')
      expect(container.textContent).toBe('Hello x')
    })

    it('renders multiple Markdown strikethrough segments', () => {
      const container = renderText('~~one~~ and ~~two~~')
      const strikes = container.querySelectorAll('del')
      expect(strikes).toHaveLength(2)
      expect(strikes[0].textContent).toBe('one')
      expect(strikes[1].textContent).toBe('two')
      expect(container.textContent).toBe('one and two')
    })

    it('keeps the XEP-0393 single-tilde form working alongside it', () => {
      const container = renderText('~~markdown~~ and ~xep~')
      const strikes = container.querySelectorAll('del')
      expect(strikes).toHaveLength(2)
      expect(strikes[0].textContent).toBe('markdown')
      expect(strikes[1].textContent).toBe('xep')
      expect(container.textContent).toBe('markdown and xep')
    })

    it('renders Markdown strikethrough with bold, italic and code', () => {
      const container = renderText('**bold** and _italic_ and ~~strike~~ and `code`')
      expect(container.querySelector('strong')?.textContent).toBe('bold')
      expect(container.querySelector('em')?.textContent).toBe('italic')
      expect(container.querySelector('del')?.textContent).toBe('strike')
      expect(container.querySelector('code')?.textContent).toBe('code')
      expect(container.textContent).toBe('bold and italic and strike and code')
    })

    it('does not strike when the markers wrap whitespace', () => {
      const container = renderText('Hello ~~ world ~~ again')
      expect(container.querySelector('del')).toBeFalsy()
      expect(container.textContent).toBe('Hello ~~ world ~~ again')
    })

    it('leaves an unmatched ~~ literal', () => {
      const container = renderText('Hello ~~world')
      expect(container.querySelector('del')).toBeFalsy()
      expect(container.textContent).toBe('Hello ~~world')
    })

    it('leaves a lone ~~ literal', () => {
      const container = renderText('Hello ~~ there')
      expect(container.querySelector('del')).toBeFalsy()
      expect(container.textContent).toBe('Hello ~~ there')
    })

    it('suppresses strikethrough when the leading tilde is escaped', () => {
      const container = renderText('Use \\~~not strike~~')
      expect(container.querySelector('del')).toBeFalsy()
      expect(container.textContent).toContain('~~not strike~~')
    })

    it('keeps tildes literal inside inline code', () => {
      const container = renderText('Type `~~not strike~~` here')
      expect(container.querySelector('del')).toBeFalsy()
      expect(container.querySelector('code')?.textContent).toBe('~~not strike~~')
    })

    it('keeps tildes literal inside a fenced code block', () => {
      const container = renderText('```\n~~not strike~~\n```')
      expect(container.querySelector('del')).toBeFalsy()
      expect(container.querySelector('pre code')?.textContent).toContain('~~not strike~~')
    })
  })

  describe('inline code (`text`)', () => {
    it('renders inline code', () => {
      const container = renderText('Hello `world`')
      expect(container.querySelector('code')).toBeTruthy()
      expect(container.querySelector('code')?.textContent).toBe('world')
    })

    it('renders code with special characters', () => {
      const container = renderText('Run `npm install`')
      expect(container.querySelector('code')?.textContent).toBe('npm install')
    })

    it('preserves spaces in inline code', () => {
      const container = renderText('Type `hello world`')
      expect(container.querySelector('code')?.textContent).toBe('hello world')
    })
  })

  describe('code blocks (```text```)', () => {
    it('renders code block', () => {
      const container = renderText('```\nconst x = 1\n```')
      expect(container.querySelector('pre')).toBeTruthy()
      expect(container.querySelector('pre code')).toBeTruthy()
    })

    it('preserves code block content', () => {
      const container = renderText('```\nfunction test() {\n  return 42\n}\n```')
      const code = container.querySelector('pre code')
      expect(code?.textContent).toContain('function test()')
    })

    it('renders code block with language hint', () => {
      const container = renderText('```javascript\nconsole.log("hello")\n```')
      expect(container.querySelector('pre code')).toBeTruthy()
      expect(container.querySelector('pre code')?.textContent).toContain('console.log')
    })

    it('shows language label when language is specified', () => {
      const container = renderText('```python\nprint("hi")\n```')
      expect(container.textContent).toContain('python')
      expect(container.querySelector('pre code')?.textContent).toContain('print("hi")')
    })

    it('renders code block without language hint as before', () => {
      const container = renderText('```\nplain code\n```')
      const code = container.querySelector('pre code')
      expect(code?.textContent).toBe('plain code')
    })
  })

  describe('blockquotes (> text)', () => {
    it('renders blockquote', () => {
      const container = renderText('> This is a quote')
      expect(container.querySelector('blockquote')).toBeTruthy()
      expect(container.querySelector('blockquote')?.textContent).toBe('This is a quote')
    })

    it('renders multi-line blockquote', () => {
      const container = renderText('> Line 1\n> Line 2')
      const quote = container.querySelector('blockquote')
      expect(quote).toBeTruthy()
      expect(quote?.textContent).toContain('Line 1')
      expect(quote?.textContent).toContain('Line 2')
    })

    it('does not treat > in middle of line as quote', () => {
      const container = renderText('x > y means greater than')
      expect(container.querySelector('blockquote')).toBeFalsy()
    })

    it('renders nested blockquote with >> syntax', () => {
      const container = renderText('>> Deep quote\n> Shallow quote')
      const outer = container.querySelector('blockquote.blockquote-decorated')
      expect(outer).toBeTruthy()
      const nested = outer?.querySelector('blockquote.blockquote-nested')
      expect(nested).toBeTruthy()
      expect(nested?.textContent).toContain('Deep quote')
      expect(outer?.textContent).toContain('Shallow quote')
    })

    it('renders mixed depth quotes with proper nesting', () => {
      const container = renderText('> Top level\n>> Nested level\n> Back to top')
      const outer = container.querySelector('blockquote.blockquote-decorated')
      expect(outer).toBeTruthy()
      expect(outer?.textContent).toContain('Top level')
      expect(outer?.textContent).toContain('Nested level')
      expect(outer?.textContent).toContain('Back to top')
      const nested = outer?.querySelector('blockquote.blockquote-nested')
      expect(nested).toBeTruthy()
      expect(nested?.textContent).toBe('Nested level')
    })

    it('uses blockquote-decorated class on outer quote', () => {
      const container = renderText('> Simple quote')
      const quote = container.querySelector('blockquote')
      expect(quote?.classList.contains('blockquote-decorated')).toBe(true)
    })

    it('renders quote text upright (not italic) and muted', () => {
      const container = renderText('> Top level\n>> Nested level')
      const outer = container.querySelector('blockquote.blockquote-decorated')!
      const nested = container.querySelector('blockquote.blockquote-nested')!
      // Community feedback: quotes must not be italic. Guard both levels.
      expect(outer.classList.contains('italic')).toBe(false)
      expect(nested.classList.contains('italic')).toBe(false)
      // ...while keeping the muted treatment.
      expect(outer.classList.contains('text-fluux-muted')).toBe(true)
      expect(nested.classList.contains('text-fluux-muted')).toBe(true)
    })

    it('treats spaced "> >" markers as nested depth (no raw > leaks)', () => {
      const container = renderText('> Top level\n> > Spaced nested')
      const outer = container.querySelector('blockquote.blockquote-decorated')
      expect(outer).toBeTruthy()
      const nested = outer?.querySelector('blockquote.blockquote-nested')
      expect(nested).toBeTruthy()
      expect(nested?.textContent).toBe('Spaced nested')
      // The inner "> " must be consumed as a quote level, not left as literal text
      expect(container.textContent).not.toContain('>')
    })

    it('treats spaced "> > >" markers as three levels deep', () => {
      const container = renderText('> > > deep')
      const outer = container.querySelector('blockquote.blockquote-decorated')
      const mid = outer?.querySelector('blockquote.blockquote-nested')
      const inner = mid?.querySelector('blockquote.blockquote-nested')
      expect(inner).toBeTruthy()
      expect(inner?.textContent).toBe('deep')
      expect(container.textContent).not.toContain('>')
    })
  })

  describe('unordered lists (-, +, *)', () => {
    it('renders list with dash marker', () => {
      const container = renderText('- First item\n- Second item')
      const ul = container.querySelector('ul')
      expect(ul).toBeTruthy()
      const items = ul?.querySelectorAll('li')
      expect(items).toHaveLength(2)
      expect(items?.[0].textContent).toBe('First item')
      expect(items?.[1].textContent).toBe('Second item')
    })

    it('renders list with plus marker', () => {
      const container = renderText('+ First item\n+ Second item')
      const ul = container.querySelector('ul')
      expect(ul).toBeTruthy()
      const items = ul?.querySelectorAll('li')
      expect(items).toHaveLength(2)
    })

    it('renders list with asterisk marker', () => {
      const container = renderText('* First item\n* Second item')
      const ul = container.querySelector('ul')
      expect(ul).toBeTruthy()
      const items = ul?.querySelectorAll('li')
      expect(items).toHaveLength(2)
    })

    it('distinguishes asterisk list from bold text', () => {
      // "* item" with space after asterisk = list item
      // "*bold*" without space = bold text
      const container = renderText('* This is a list item\n*This is bold*')
      expect(container.querySelector('ul')).toBeTruthy()
      expect(container.querySelector('strong')).toBeTruthy()
    })

    it('renders single item list', () => {
      const container = renderText('- Only item')
      const ul = container.querySelector('ul')
      expect(ul).toBeTruthy()
      expect(ul?.querySelectorAll('li')).toHaveLength(1)
    })

    it('renders inline styling within list items', () => {
      const container = renderText('- Item with **bold** text\n- Item with _italic_ text')
      const items = container.querySelectorAll('li')
      expect(items[0].querySelector('strong')?.textContent).toBe('bold')
      expect(items[1].querySelector('em')?.textContent).toBe('italic')
    })

    it('renders URLs within list items', () => {
      const container = renderText('- Check https://example.com\n- Visit https://test.org')
      const items = container.querySelectorAll('li')
      expect(items[0].querySelector('a')).toBeTruthy()
      expect(items[1].querySelector('a')).toBeTruthy()
    })

    it('does not treat dash in middle of line as list', () => {
      const container = renderText('This is not - a list')
      expect(container.querySelector('ul')).toBeFalsy()
    })

    it('handles text before and after list', () => {
      const container = renderText('Intro text\n- Item 1\n- Item 2\nOutro text')
      expect(container.querySelector('ul')).toBeTruthy()
      expect(container.textContent).toContain('Intro text')
      expect(container.textContent).toContain('Outro text')
    })
  })

  describe('ordered lists (1., 2., etc.)', () => {
    it('renders numbered list', () => {
      const container = renderText('1. First item\n2. Second item\n3. Third item')
      const ol = container.querySelector('ol')
      expect(ol).toBeTruthy()
      const items = ol?.querySelectorAll('li')
      expect(items).toHaveLength(3)
      expect(items?.[0].textContent).toBe('First item')
      expect(items?.[1].textContent).toBe('Second item')
      expect(items?.[2].textContent).toBe('Third item')
    })

    it('preserves start number', () => {
      const container = renderText('5. Fifth item\n6. Sixth item')
      const ol = container.querySelector('ol')
      expect(ol?.getAttribute('start')).toBe('5')
    })

    it('renders single item ordered list', () => {
      const container = renderText('1. Only item')
      const ol = container.querySelector('ol')
      expect(ol).toBeTruthy()
      expect(ol?.querySelectorAll('li')).toHaveLength(1)
    })

    it('renders inline styling within ordered list items', () => {
      const container = renderText('1. Item with **bold** text\n2. Item with `code`')
      const items = container.querySelectorAll('li')
      expect(items[0].querySelector('strong')?.textContent).toBe('bold')
      expect(items[1].querySelector('code')?.textContent).toBe('code')
    })

    it('does not treat number in middle of line as list', () => {
      const container = renderText('I have 3. things to say')
      expect(container.querySelector('ol')).toBeFalsy()
    })

    it('handles AI-style numbered instructions', () => {
      const container = renderText('Here are the steps:\n1. First, do this\n2. Then, do that\n3. Finally, finish')
      const ol = container.querySelector('ol')
      expect(ol).toBeTruthy()
      expect(ol?.querySelectorAll('li')).toHaveLength(3)
    })
  })

  describe('headings (# text)', () => {
    it('renders H1 heading', () => {
      const container = renderText('# Hello World')
      const heading = container.querySelector('div.text-lg')
      expect(heading).toBeTruthy()
      expect(heading?.textContent).toBe('Hello World')
      expect(heading?.classList.contains('font-bold')).toBe(true)
    })

    it('renders H2 heading', () => {
      const container = renderText('## Subtitle')
      const heading = container.querySelector('div.text-base')
      expect(heading).toBeTruthy()
      expect(heading?.textContent).toBe('Subtitle')
      expect(heading?.classList.contains('font-semibold')).toBe(true)
    })

    it('renders H3 heading', () => {
      const container = renderText('### Section')
      const heading = container.querySelector('div.text-sm')
      expect(heading).toBeTruthy()
      expect(heading?.textContent).toBe('Section')
      expect(heading?.classList.contains('font-semibold')).toBe(true)
    })

    it('renders H4 heading same as H3', () => {
      const container = renderText('#### Subsection')
      const heading = container.querySelector('div.text-sm')
      expect(heading).toBeTruthy()
      expect(heading?.textContent).toBe('Subsection')
    })

    it('renders inline styles within heading', () => {
      const container = renderText('# This is *important*')
      const heading = container.querySelector('div.text-lg')
      expect(heading).toBeTruthy()
      expect(heading?.querySelector('strong')?.textContent).toBe('important')
    })

    it('renders URL within heading', () => {
      const container = renderText('# Check https://example.com')
      const heading = container.querySelector('div.text-lg')
      expect(heading?.querySelector('a')).toBeTruthy()
    })

    it('does not treat # without space as heading', () => {
      const container = renderText('#hashtag')
      expect(container.querySelector('div.text-lg')).toBeFalsy()
      expect(container.textContent).toContain('#hashtag')
    })

    it('does not treat # in middle of line as heading', () => {
      const container = renderText('Use # for heading')
      expect(container.querySelector('div.text-lg')).toBeFalsy()
    })

    it('renders multiple headings', () => {
      const container = renderText('# First\n## Second')
      expect(container.querySelector('div.text-lg')).toBeTruthy()
      expect(container.querySelector('div.text-base')).toBeTruthy()
    })

    it('renders heading after list (flushes list)', () => {
      const container = renderText('- item\n# Title')
      expect(container.querySelector('ul')).toBeTruthy()
      expect(container.querySelector('div.text-lg')).toBeTruthy()
    })

    it('renders heading mixed with other block elements', () => {
      const container = renderText('# Title\n- item\n> quote')
      expect(container.querySelector('div.text-lg')).toBeTruthy()
      expect(container.querySelector('ul')).toBeTruthy()
      expect(container.querySelector('blockquote')).toBeTruthy()
    })

    it('does not render five hashes as heading', () => {
      const container = renderText('##### Not a heading')
      expect(container.querySelector('div.text-lg')).toBeFalsy()
      expect(container.querySelector('div.text-base')).toBeFalsy()
      expect(container.querySelector('div.text-sm')).toBeFalsy()
    })
  })

  describe('mixed lists and other block elements', () => {
    it('handles unordered list followed by ordered list', () => {
      const container = renderText('- Bullet 1\n- Bullet 2\n1. Number 1\n2. Number 2')
      expect(container.querySelector('ul')).toBeTruthy()
      expect(container.querySelector('ol')).toBeTruthy()
    })

    it('handles blockquote followed by list', () => {
      const container = renderText('> Quote here\n- List item')
      expect(container.querySelector('blockquote')).toBeTruthy()
      expect(container.querySelector('ul')).toBeTruthy()
    })

    it('handles list followed by blockquote', () => {
      const container = renderText('- List item\n> Quote here')
      expect(container.querySelector('ul')).toBeTruthy()
      expect(container.querySelector('blockquote')).toBeTruthy()
    })

    it('handles complex mixed content', () => {
      const text = `Here's a summary:

- First point
- Second point

Steps to follow:
1. Do this
2. Do that

> Important note`
      const container = renderText(text)
      expect(container.querySelector('ul')).toBeTruthy()
      expect(container.querySelector('ol')).toBeTruthy()
      expect(container.querySelector('blockquote')).toBeTruthy()
    })
  })

  describe('URLs', () => {
    it('renders a room message URI intact beside a web URL', () => {
      const uri = 'xmpp:team@conference.example.org?join;msg=archive%3Bid%3D1'
      const container = renderText(`See <${uri}> and https://example.org`)
      const links = container.querySelectorAll('a')
      expect([...links].map(link => link.getAttribute('href'))).toEqual([uri, 'https://example.org'])
      expect(links[0].textContent).toBe(uri)
    })

    // Namespace identifiers are ordinary XMPP-room text, not navigation links.
    // The shared matcher also supplies the mobile Copy link list.
    it.each(['urn:xmpp:mam:2', 'xmpp:mam:2', 'prefixxmpp:alice@example.org', 'urn:xmpp:alice@example.org'])('keeps a namespace or embedded scheme as text: %s', text => {
      const container = renderText(text)
      expect(container.textContent).toBe(text)
      expect(container.querySelector('a')).toBeNull()
      expect(extractLinks(text)).toEqual([])
    })

    it('renders URLs as links', () => {
      const container = renderText('Visit https://example.com')
      const link = container.querySelector('a')
      expect(link).toBeTruthy()
      expect(link?.href).toBe('https://example.com/')
      expect(link?.textContent).toBe('https://example.com')
    })

    it('renders multiple URLs', () => {
      const container = renderText('See https://a.com and https://b.com')
      const links = container.querySelectorAll('a')
      expect(links).toHaveLength(2)
    })

    it('renders http URLs', () => {
      const container = renderText('Visit http://example.com')
      const link = container.querySelector('a')
      expect(link?.href).toBe('http://example.com/')
    })

    it('sets target="_blank" on links', () => {
      const container = renderText('Visit https://example.com')
      const link = container.querySelector('a')
      expect(link?.target).toBe('_blank')
    })

    it('sets rel="noopener noreferrer" on links', () => {
      const container = renderText('Visit https://example.com')
      const link = container.querySelector('a')
      expect(link?.rel).toBe('noopener noreferrer')
    })

    it('excludes trailing > from angle-bracketed URLs', () => {
      const container = renderText('See <https://github.com/issues/123>')
      const link = container.querySelector('a')
      expect(link).toBeTruthy()
      expect(link?.href).toBe('https://github.com/issues/123')
      expect(link?.textContent).toBe('https://github.com/issues/123')
      // The > should be text, not part of the link
      expect(container.textContent).toContain('>')
    })

    it('handles angle-bracketed URL with fragment', () => {
      const container = renderText('Check <https://github.com/org/repo/issues/3397#issuecomment-123>')
      const link = container.querySelector('a')
      expect(link?.href).toBe('https://github.com/org/repo/issues/3397#issuecomment-123')
      expect(link?.textContent).not.toContain('>')
    })
  })

  describe('@mentions (room context — regex fallback enabled)', () => {
    // In room context, a nickname is provided which enables the regex @mention fallback
    const renderRoomText = (text: string) => {
      const { container } = render(<div>{renderStyledMessage(text, undefined, 'myNick')}</div>)
      return container
    }

    it('renders @mention as highlighted span', () => {
      const container = renderRoomText('Hello @alice!')
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('@alice')
    })

    it('renders multiple mentions', () => {
      const container = renderRoomText('@alice and @bob please review')
      const mentions = container.querySelectorAll('[data-mention]')
      expect(mentions).toHaveLength(2)
      expect(mentions[0].textContent).toBe('@alice')
      expect(mentions[1].textContent).toBe('@bob')
    })

    it('renders @all mention', () => {
      const container = renderRoomText('Hey @all, meeting in 5 minutes!')
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('@all')
    })

    it('renders mention at start of message', () => {
      const container = renderRoomText('@alice check this out')
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('@alice')
    })

    it('renders mention at end of message', () => {
      const container = renderRoomText('Thanks @alice')
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('@alice')
    })

    it('does not render email addresses as mentions', () => {
      const container = renderRoomText('Contact me at user@example.com')
      // The @example part should not be styled as a mention when part of email
      expect(container.textContent).toContain('user@example.com')
    })

    it('does not render @domain.tld references as mentions', () => {
      // "@nsa.gov" is a domain reference, not a mention: the whole token must
      // stay plain text — never split into a "@nsa" mention plus a ".gov" tail.
      const container = renderRoomText('@nsa.gov publicly stated their goal')
      expect(container.querySelector('[data-mention]')).toBeFalsy()
      expect(container.textContent).toContain('@nsa.gov')
    })

    it('does not render @host.domain references mid-message as mentions', () => {
      const container = renderRoomText('ping @bob.dev now')
      expect(container.querySelector('[data-mention]')).toBeFalsy()
      expect(container.textContent).toContain('@bob.dev')
    })

    it('still highlights a mention followed by a sentence period', () => {
      const container = renderRoomText('Thanks @alice.')
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('@alice')
    })

    it('renders mentions with URLs correctly', () => {
      const container = renderRoomText('@alice check https://example.com')
      expect(container.querySelector('[data-mention]')).toBeTruthy()
      expect(container.querySelector('a')).toBeTruthy()
    })

    it('renders mentions with styled text', () => {
      const container = renderRoomText('@alice this is *important*')
      expect(container.querySelector('[data-mention]')).toBeTruthy()
      expect(container.querySelector('strong')).toBeTruthy()
    })

    it('uses XEP-0372 mention ranges when provided', () => {
      const mentions = [
        { begin: 4, end: 10, type: 'mention' as const, uri: 'xmpp:room@conf/alice' }
      ]
      const { container } = render(<div>{renderStyledMessage('Hey @alice, check this!', mentions)}</div>)
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('@alice')
    })

    it('uses XEP-0372 ranges for multiple mentions', () => {
      const mentions = [
        { begin: 0, end: 4, type: 'mention' as const, uri: 'xmpp:room@conf/bob' },
        { begin: 9, end: 15, type: 'mention' as const, uri: 'xmpp:room@conf/carol' }
      ]
      const { container } = render(<div>{renderStyledMessage('@bob and @carol please', mentions)}</div>)
      const mentionSpans = container.querySelectorAll('[data-mention]')
      expect(mentionSpans).toHaveLength(2)
      expect(mentionSpans[0].textContent).toBe('@bob')
      expect(mentionSpans[1].textContent).toBe('@carol')
    })

    // Mention color must match the sender's displayed color (e.g. a roster
    // contact's XEP-0392 color), not just the nick hash. renderStyledMessage
    // takes a resolveMentionColor callback so RoomView can supply the same
    // color resolution used for the nickname header.
    it('colors the mention with the resolver result', () => {
      const resolve = (id: string) => (id === 'alice' ? 'var(--contact-alice)' : undefined)
      const { container } = render(
        <div>{renderStyledMessage('Hello @alice!', undefined, 'myNick', undefined, true, resolve)}</div>
      )
      const mention = container.querySelector('[data-mention="alice"]') as HTMLElement
      expect(mention).toBeTruthy()
      expect(mention.style.color).toBe('var(--contact-alice)')
    })

    it('tints the pill with color-mix so a CSS-variable color works', () => {
      const resolve = () => 'var(--fluux-text-self)'
      // jsdom's CSSOM drops color-mix(), so inspect the serialized markup instead.
      const html = renderToStaticMarkup(
        <div>{renderStyledMessage('Hello @me!', undefined, 'myNick', undefined, true, resolve)}</div>
      )
      expect(html).toContain('color:var(--fluux-text-self)')
      expect(html).toContain('background-color:color-mix(in srgb, var(--fluux-text-self) 8%, transparent)')
    })

    it('falls back to the nick-hash color when the resolver returns undefined', () => {
      const resolve = () => undefined
      const { container } = render(
        <div>{renderStyledMessage('Hello @bob!', undefined, 'myNick', undefined, true, resolve)}</div>
      )
      const mention = container.querySelector('[data-mention="bob"]') as HTMLElement
      expect(mention).toBeTruthy()
      expect(mention.style.color).toBeTruthy()
    })

    // Unicode nickname support (regression tests)
    it('renders mention with accented characters', () => {
      const container = renderRoomText('@Jérôme is here')
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('@Jérôme')
    })

    it('renders mention with German umlauts', () => {
      const container = renderRoomText('Hello @Müller')
      const mention = container.querySelector('[data-mention]')
      expect(mention?.textContent).toBe('@Müller')
    })

    it('renders mention with Spanish characters', () => {
      const container = renderRoomText('Hola @Señorita')
      const mention = container.querySelector('[data-mention]')
      expect(mention?.textContent).toBe('@Señorita')
    })

    it('renders mention with Cyrillic characters', () => {
      const container = renderRoomText('Привет @Иван')
      const mention = container.querySelector('[data-mention]')
      expect(mention?.textContent).toBe('@Иван')
    })

    it('renders mention with Chinese characters', () => {
      const container = renderRoomText('你好 @小明')
      const mention = container.querySelector('[data-mention]')
      expect(mention?.textContent).toBe('@小明')
    })

    it('renders mention with Japanese characters', () => {
      const container = renderRoomText('@田中さん please check')
      const mention = container.querySelector('[data-mention]')
      expect(mention?.textContent).toBe('@田中さん')
    })

    it('renders mention with Arabic characters', () => {
      const container = renderRoomText('مرحبا @محمد')
      const mention = container.querySelector('[data-mention]')
      expect(mention?.textContent).toBe('@محمد')
    })

    it('renders mention with mixed Unicode and ASCII', () => {
      const container = renderRoomText('@José123 joined')
      const mention = container.querySelector('[data-mention]')
      expect(mention?.textContent).toBe('@José123')
    })

    it('renders multiple Unicode mentions', () => {
      const container = renderRoomText('@Jérôme et @François sont là')
      const mentions = container.querySelectorAll('[data-mention]')
      expect(mentions).toHaveLength(2)
      expect(mentions[0].textContent).toBe('@Jérôme')
      expect(mentions[1].textContent).toBe('@François')
    })
  })

  describe('@mentions (1:1 chat — no mention highlighting)', () => {
    // In 1:1 chats, no nickname/knownNicks/mentions are provided,
    // so @words should NOT be colorized as mentions
    it('does not colorize @words in 1:1 chat context', () => {
      const container = renderText('Un pointing @commit marche aussi')
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeFalsy()
      expect(container.textContent).toContain('@commit')
    })

    it('does not colorize multiple @words in 1:1 chat', () => {
      const container = renderText('@alice and @bob are not mentions here')
      const mentions = container.querySelectorAll('[data-mention]')
      expect(mentions).toHaveLength(0)
    })

    it('still renders XEP-0372 mentions even in 1:1 context', () => {
      // XEP-0372 mentions are always rendered (server explicitly marked them)
      const mentions = [
        { begin: 4, end: 10, type: 'mention' as const, uri: 'xmpp:user@server' }
      ]
      const { container } = render(<div>{renderStyledMessage('Hey @alice, check this!', mentions)}</div>)
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('@alice')
    })

    it('preserves other styling in 1:1 chat without mention highlighting', () => {
      const container = renderText('@commit is *important* https://example.com')
      expect(container.querySelector('[data-mention]')).toBeFalsy()
      expect(container.querySelector('strong')).toBeTruthy()
      expect(container.querySelector('a')).toBeTruthy()
    })
  })

  describe('IRC-style prefix mentions (nick: / nick,)', () => {
    const knownNicks = new Set(['Holger', 'raver', 'alice'])

    it('highlights known nick with colon at start', () => {
      const { container } = render(<div>{renderStyledMessage('Holger: check this', undefined, undefined, knownNicks)}</div>)
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('Holger')
    })

    it('highlights known nick with comma at start', () => {
      const { container } = render(<div>{renderStyledMessage('raver, look at this', undefined, undefined, knownNicks)}</div>)
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('raver')
    })

    it('does NOT highlight unknown nick', () => {
      const { container } = render(<div>{renderStyledMessage('stranger: hello', undefined, undefined, knownNicks)}</div>)
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeFalsy()
    })

    it('does NOT highlight without knownNicks', () => {
      const { container } = render(<div>{renderStyledMessage('Holger: check this')}</div>)
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeFalsy()
    })

    it('does NOT interfere with bold formatting', () => {
      const { container } = render(<div>{renderStyledMessage('**Important:** read this', undefined, undefined, knownNicks)}</div>)
      const mention = container.querySelector('[data-mention]')
      expect(mention).toBeFalsy()
      expect(container.querySelector('strong')).toBeTruthy()
    })

    it('coexists with self-mention nickname detection', () => {
      // Message starts with "alice:" (IRC prefix) and self-nick is "alice"
      const { container } = render(<div>{renderStyledMessage('alice: hey there', undefined, 'alice', knownNicks)}</div>)
      const mentions = container.querySelectorAll('[data-mention]')
      // Should highlight once (self-mention and IRC prefix overlap)
      expect(mentions).toHaveLength(1)
      expect(mentions[0].textContent).toBe('alice')
    })
  })

  describe('per-user mention colors', () => {
    it('sets data-mention attribute with nick from regex @mention', () => {
      // Room context: nickname enables regex fallback
      const { container } = render(<div>{renderStyledMessage('Hello @alice', undefined, 'myNick')}</div>)
      const mention = container.querySelector('[data-mention="alice"]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('@alice')
    })

    it('extracts nick from XEP-0372 URI into data-mention', () => {
      const mentions = [
        { begin: 0, end: 7, type: 'mention' as const, uri: 'xmpp:room@conf/Oliver' }
      ]
      const { container } = render(<div>{renderStyledMessage('@Oliver hey!', mentions)}</div>)
      const mention = container.querySelector('[data-mention="Oliver"]')
      expect(mention).toBeTruthy()
      expect(mention?.textContent).toBe('@Oliver')
    })

    it('uses inline style color for identified mentions', () => {
      // Room context: nickname enables regex fallback + dark mode
      const { container } = render(<div>{renderStyledMessage('Hey @alice', undefined, 'myNick', undefined, true)}</div>)
      const mention = container.querySelector('[data-mention="alice"]') as HTMLElement
      expect(mention).toBeTruthy()
      // Should have inline color style (not brand class)
      expect(mention.style.color).toBeTruthy()
      expect(mention.classList.contains('text-fluux-brand-on-tint')).toBe(false)
    })

    it('uses consistent color per user (same nick = same color)', () => {
      // Room context: nickname enables regex fallback
      const { container } = render(<div>{renderStyledMessage('@alice said hi to @bob then @alice replied', undefined, 'myNick')}</div>)
      const mentions = container.querySelectorAll('[data-mention]') as NodeListOf<HTMLElement>
      expect(mentions).toHaveLength(3)
      // Both @alice mentions should have the same color
      expect(mentions[0].style.color).toBe(mentions[2].style.color)
      // @bob should have a different color
      expect(mentions[0].style.color).not.toBe(mentions[1].style.color)
    })

    it('different users get different colors', () => {
      const mentions = [
        { begin: 0, end: 4, type: 'mention' as const, uri: 'xmpp:room@conf/bob' },
        { begin: 9, end: 15, type: 'mention' as const, uri: 'xmpp:room@conf/carol' }
      ]
      const { container } = render(<div>{renderStyledMessage('@bob and @carol please', mentions)}</div>)
      const spans = container.querySelectorAll('[data-mention]') as NodeListOf<HTMLElement>
      expect(spans[0].style.color).not.toBe(spans[1].style.color)
    })

    it('falls back to brand color for @all (no nick in URI)', () => {
      const mentions = [
        { begin: 0, end: 4, type: 'mention' as const, uri: 'xmpp:room@conf' }
      ]
      const { container } = render(<div>{renderStyledMessage('@all check this', mentions)}</div>)
      const mention = container.querySelector('[data-mention]') as HTMLElement
      expect(mention).toBeTruthy()
      // @all has no nick → falls back to brand color class
      expect(mention.classList.contains('text-fluux-brand-on-tint')).toBe(true)
      expect(mention.style.color).toBeFalsy()
    })

    it('generates different colors for dark vs light mode', () => {
      // Room context: nickname enables regex fallback
      const { container: darkContainer } = render(<div>{renderStyledMessage('Hey @alice', undefined, 'myNick', undefined, true)}</div>)
      const { container: lightContainer } = render(<div>{renderStyledMessage('Hey @alice', undefined, 'myNick', undefined, false)}</div>)
      const darkMention = darkContainer.querySelector('[data-mention="alice"]') as HTMLElement
      const lightMention = lightContainer.querySelector('[data-mention="alice"]') as HTMLElement
      expect(darkMention.style.color).toBeTruthy()
      expect(lightMention.style.color).toBeTruthy()
      expect(darkMention.style.color).not.toBe(lightMention.style.color)
    })

    it('sets identifier for IRC-style prefix mentions', () => {
      const knownNicks = new Set(['Holger'])
      const { container } = render(<div>{renderStyledMessage('Holger: check this', undefined, undefined, knownNicks)}</div>)
      const mention = container.querySelector('[data-mention="Holger"]')
      expect(mention).toBeTruthy()
    })
  })

  describe('escape sequences', () => {
    it('escapes asterisks', () => {
      const container = renderText('Use \\*not bold\\*')
      expect(container.querySelector('strong')).toBeFalsy()
      expect(container.textContent).toContain('*not bold*')
    })

    it('escapes double asterisks', () => {
      const container = renderText('Use \\*\\*not bold\\*\\*')
      expect(container.querySelector('strong')).toBeFalsy()
      expect(container.textContent).toContain('**not bold**')
    })

    it('escapes underscores', () => {
      const container = renderText('Use \\_not italic\\_')
      expect(container.querySelector('em')).toBeFalsy()
      expect(container.textContent).toContain('_not italic_')
    })

    it('escapes tildes', () => {
      const container = renderText('Use \\~not strike\\~')
      expect(container.querySelector('del')).toBeFalsy()
      expect(container.textContent).toContain('~not strike~')
    })

    it('escapes backticks', () => {
      const container = renderText('Use \\`not code\\`')
      expect(container.querySelector('code')).toBeFalsy()
      expect(container.textContent).toContain('`not code`')
    })
  })

  describe('combined styles', () => {
    it('renders multiple different styles', () => {
      const container = renderText('*bold* and _italic_ and `code`')
      expect(container.querySelector('strong')).toBeTruthy()
      expect(container.querySelector('em')).toBeTruthy()
      expect(container.querySelector('code')).toBeTruthy()
    })

    it('renders styled text with URLs', () => {
      const container = renderText('Check *this* at https://example.com')
      expect(container.querySelector('strong')).toBeTruthy()
      expect(container.querySelector('a')).toBeTruthy()
    })

    it('renders Markdown bold with other styles', () => {
      const container = renderText('**bold** and _italic_ and ~strike~')
      expect(container.querySelector('strong')?.textContent).toBe('bold')
      expect(container.querySelector('em')).toBeTruthy()
      expect(container.querySelector('del')).toBeTruthy()
    })

    it('renders Markdown bold with URLs', () => {
      const container = renderText('Check **this** at https://example.com')
      expect(container.querySelector('strong')?.textContent).toBe('this')
      expect(container.querySelector('a')).toBeTruthy()
    })
  })

  describe('edge cases', () => {
    it('handles single character bold', () => {
      const container = renderText('*a*')
      expect(container.querySelector('strong')?.textContent).toBe('a')
    })

    it('handles styling at start of text', () => {
      const container = renderText('*bold* text')
      expect(container.querySelector('strong')?.textContent).toBe('bold')
    })

    it('handles styling at end of text', () => {
      const container = renderText('text *bold*')
      expect(container.querySelector('strong')?.textContent).toBe('bold')
    })

    it('handles newlines', () => {
      const container = renderText('Line 1\nLine 2')
      expect(container.textContent).toContain('Line 1')
      expect(container.textContent).toContain('Line 2')
    })

    it('handles mixed content with newlines', () => {
      const container = renderText('*bold*\n_italic_')
      expect(container.querySelector('strong')).toBeTruthy()
      expect(container.querySelector('em')).toBeTruthy()
    })
  })
})

describe('newline handling', () => {
  const renderText = (text: string) => {
    const { container } = render(<div>{renderStyledMessage(text)}</div>)
    return container
  }

  it('renders simple multiline text with br elements', () => {
    const container = renderText('Line 1\nLine 2')
    const brs = container.querySelectorAll('br')
    expect(brs.length).toBeGreaterThanOrEqual(1)
  })

  it('renders three lines correctly', () => {
    const container = renderText('A\nB\nC')
    expect(container.textContent).toBe('ABC')
    const brs = container.querySelectorAll('br')
    expect(brs).toHaveLength(2)
  })

  it('preserves empty lines', () => {
    const container = renderText('Line 1\n\nLine 3')
    // Should have 2 br elements (after Line 1, after empty line)
    const brs = container.querySelectorAll('br')
    expect(brs.length).toBeGreaterThanOrEqual(2)
  })
})

describe('CRLF handling', () => {
  const renderText = (text: string) => {
    const { container } = render(<div>{renderStyledMessage(text)}</div>)
    return container
  }

  it('handles CRLF (Windows-style) line endings with br', () => {
    const container = renderText('Line 1\r\nLine 2')
    expect(container.textContent).toContain('Line 1')
    expect(container.textContent).toContain('Line 2')
    expect(container.querySelectorAll('br')).toHaveLength(1)
  })

  it('handles CR only line endings with br', () => {
    const container = renderText('Line 1\rLine 2')
    expect(container.textContent).toContain('Line 1')
    expect(container.textContent).toContain('Line 2')
    expect(container.querySelectorAll('br')).toHaveLength(1)
  })
})

describe('renderQuotePreview', () => {
  const renderPreview = (text: string) => {
    const { container } = render(<div>{renderQuotePreview(text)}</div>)
    return container
  }

  it('renders a quote as a vertical-bar blockquote (never decorated)', () => {
    const container = renderPreview('> quoted text')
    expect(container.querySelector('blockquote.blockquote-nested')).toBeTruthy()
    expect(container.querySelector('blockquote.blockquote-decorated')).toBeFalsy()
    expect(container.querySelector('blockquote')?.textContent).toBe('quoted text')
  })

  it('nests deeper levels as nested bars', () => {
    const container = renderPreview('> a\n> > b')
    const outer = container.querySelector('blockquote.blockquote-nested')
    expect(outer).toBeTruthy()
    const inner = outer?.querySelector('blockquote.blockquote-nested')
    expect(inner).toBeTruthy()
    expect(inner?.textContent).toBe('b')
    expect(container.textContent).not.toContain('>')
  })

  it('renders mixed plain and quoted content without leaking markers', () => {
    const container = renderPreview('An explosion occurred.\n> > 7 people are dead.')
    expect(container.textContent).toContain('An explosion occurred.')
    expect(container.querySelector('blockquote')?.textContent).toContain('7 people are dead.')
    expect(container.textContent).not.toContain('>')
  })

  it('returns plain text unchanged when there is no quote', () => {
    const container = renderPreview('just a normal reply')
    expect(container.querySelector('blockquote')).toBeFalsy()
    expect(container.textContent).toBe('just a normal reply')
  })
})

describe('preview / renderer parity for code spans', () => {
  // The conversation-list preview and the rendered body must agree on what a
  // code span contains: markup inside a code span stays literal in both.
  const renderedText = (text: string) => {
    const { container } = render(<div>{renderStyledMessage(text)}</div>)
    return container.textContent
  }

  const cases = [
    '`*x*`',
    '`_x_`',
    '`~x~`',
    '`~~x~~`',
    '`**x**`',
    '*bold* then `*literal*` then _italic_',
    'Run `npm install` now',
    '```\n*not bold* and _not italic_\n```',
    '*bold*```\ncode\n```',
    '```\ncode\n```*bold*',
    '_before_```\ncode\n```_after_',
    '*before```\ncode\n```after*',
    '_before```\ncode\n```after_',
    '*bold*`code`',
    '`code`*bold*',
    '_before_`code`_after_',
  ]

  it.each(cases)('preview matches rendered text for %j', (body) => {
    expect(getMessagePreview({ body })).toEqual({ type: 'text', text: renderedText(body) })
  })
})

const wrapKey = (id: string) => ({ scope: null, id, from: null, instant: null })
const WRAP_M1 = wrapKey('m1')

function desktopViewerHost() {
  let restore: () => void
  beforeEach(() => { restore = setPlatformForTesting({ shell: 'desktop' }) })
  afterEach(() => restore())
}

// Source: FLM-399 — "Wrap lines" button on every message code block.
describe('code block wrap button', () => {
  desktopViewerHost()
  const longLine = 'I am Adrien from ProcessOne, following up on Jérôme email. We would be glad to have process'
  const body = (n = 1) => Array.from({ length: n }, (_, i) => '```\n' + longLine + i + '\n```').join('\n')

  beforeEach(() => useWrappedCodeBlocksStore.getState().clear())

  it('shows the button left of Expand and starts unwrapped', () => {
    const { container } = render(<div>{renderStyledMessage(body(), undefined, undefined, undefined, undefined, undefined, WRAP_M1)}</div>)
    const buttons = [...container.querySelectorAll('button')]
    expect(buttons.map((b) => b.title)).toEqual(['chat.wrapLines', 'chat.expandCode', 'chat.copyCode'])
    expect(buttons[0].getAttribute('aria-pressed')).toBe('false')
    expect(container.querySelector('pre')?.className).not.toContain('whitespace-pre-wrap')
  })

  it('wraps on click without changing the text, and unwraps on a second click', () => {
    const { container } = render(<div>{renderStyledMessage(body(), undefined, undefined, undefined, undefined, undefined, WRAP_M1)}</div>)
    fireEvent.click(screen.getByTitle('chat.wrapLines'))
    expect(container.querySelector('pre')?.className).toContain('whitespace-pre-wrap')
    expect(container.querySelector('pre code')?.textContent).toBe(longLine + '0')
    expect(screen.getByTitle('chat.unwrapLines').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByTitle('chat.unwrapLines'))
    expect(container.querySelector('pre')?.className).not.toContain('whitespace-pre-wrap')
  })

  it('wraps only the clicked block when a message has two', () => {
    const { container } = render(<div>{renderStyledMessage(body(2), undefined, undefined, undefined, undefined, undefined, WRAP_M1)}</div>)
    fireEvent.click(screen.getAllByTitle('chat.wrapLines')[1])
    const pres = container.querySelectorAll('pre')
    expect(pres[0].className).not.toContain('whitespace-pre-wrap')
    expect(pres[1].className).toContain('whitespace-pre-wrap')
  })

  it('keeps the state when the block is unmounted and rendered again', () => {
    const first = render(<div>{renderStyledMessage(body(), undefined, undefined, undefined, undefined, undefined, WRAP_M1)}</div>)
    fireEvent.click(screen.getByTitle('chat.wrapLines'))
    first.unmount()
    const { container } = render(<div>{renderStyledMessage(body(), undefined, undefined, undefined, undefined, undefined, WRAP_M1)}</div>)
    expect(container.querySelector('pre')?.className).toContain('whitespace-pre-wrap')
  })

  it('copies the original text even while wrapped, and says so', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(<div>{renderStyledMessage(body(), undefined, undefined, undefined, undefined, undefined, WRAP_M1)}</div>)
    fireEvent.click(screen.getByTitle('chat.wrapLines'))
    fireEvent.click(screen.getByTitle('chat.copyCode'))
    expect(writeText).toHaveBeenCalledWith(longLine + '0')
    expect(await screen.findByTitle('chat.codeCopied')).toBeTruthy()
  })

  it('opens the desktop enlarged view in the block mode, with its own button', () => {
    render(<div>{renderStyledMessage(body(), undefined, undefined, undefined, undefined, undefined, WRAP_M1)}</div>)
    fireEvent.click(screen.getByTitle('chat.wrapLines'))
    fireEvent.click(screen.getByTitle('chat.expandCode'))
    const modalPre = [...document.querySelectorAll('pre')].find((p) => p.className.includes('min-h-full'))!
    expect(modalPre.className).toContain('whitespace-pre-wrap')
    // Desktop shares the inline preference; the phone viewer keeps its own.
    fireEvent.click(screen.getAllByTitle('chat.unwrapLines')[1])
    expect(modalPre.className).not.toContain('whitespace-pre-wrap')
    expect(useWrappedCodeBlocksStore.getState().isWrapped(WRAP_M1, 0)).toBe(false)
  })

  it('works as local state when no message id is given', () => {
    const { container } = render(<div>{renderStyledMessage(body())}</div>)
    fireEvent.click(screen.getByTitle('chat.wrapLines'))
    expect(container.querySelector('pre')?.className).toContain('whitespace-pre-wrap')
  })
})

// Source: review FLM-404 R4 — code controls must not trigger the row's click
// (a search preview closes and navigates away on a row click).
describe('code block controls inside a clickable row', () => {
  desktopViewerHost()
  beforeEach(() => useWrappedCodeBlocksStore.getState().clear())
  const renderRow = () => {
    const onRowClick = vi.fn()
    render(
      <div onClick={onRowClick} data-testid="row">
        {renderStyledMessage('```\nlong line\n```', undefined, undefined, undefined, undefined, undefined, wrapKey('k1'))}
        <span>plain text</span>
      </div>,
    )
    return onRowClick
  }

  it('wrap, expand and copy clicks do not reach the row', () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true })
    const onRowClick = renderRow()
    fireEvent.click(screen.getByTitle('chat.wrapLines'))
    fireEvent.click(screen.getByTitle('chat.copyCode'))
    fireEvent.click(screen.getByTitle('chat.expandCode'))
    expect(onRowClick).not.toHaveBeenCalled()
  })

  it('enlarged view clicks (portal) do not reach the row, ordinary row clicks still do', () => {
    const onRowClick = renderRow()
    fireEvent.click(screen.getByTitle('chat.expandCode'))
    fireEvent.click(screen.getAllByTitle('chat.wrapLines')[1])
    expect(onRowClick).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('plain text'))
    expect(onRowClick).toHaveBeenCalledTimes(1)
  })
})

// Inline and desktop enlarged-view wrapping can grow the message row, so both
// must use the list's live-edge runner. Phone viewer wrapping leaves the row alone.
describe('code block wrap and the live edge', () => {
  desktopViewerHost()
  beforeEach(() => useWrappedCodeBlocksStore.getState().clear())

  it('runs the wrap through the list runner, and the change still happens', () => {
    const run = vi.fn((grow: () => void) => grow())
    render(
      <LiveEdgeGrowthContext.Provider value={run}>
        {renderStyledMessage('```\nline\n```', undefined, undefined, undefined, undefined, undefined, wrapKey('k9'))}
      </LiveEdgeGrowthContext.Provider>,
    )
    fireEvent.click(screen.getByTitle('chat.wrapLines'))
    expect(run).toHaveBeenCalledTimes(1)
    expect(useWrappedCodeBlocksStore.getState().isWrapped(wrapKey('k9'), 0)).toBe(true)
    fireEvent.click(screen.getByTitle('chat.expandCode'))
    fireEvent.click(screen.getAllByTitle('chat.unwrapLines')[1])
    expect(run).toHaveBeenCalledTimes(2)
    expect(useWrappedCodeBlocksStore.getState().isWrapped(wrapKey('k9'), 0)).toBe(false)
  })
})
