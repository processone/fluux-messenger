import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import type { ComponentProps } from 'react'
import { BottomNav, MoreList, useBottomNav } from './BottomNav'
import { setPlatformForTesting } from '@/platform'
import { Avatar } from '../Avatar'

const paneMode = vi.hoisted(() => ({ value: 'one' as 'one' | 'two' | 'slide-over' }))
const LABELS: Record<string, string> = {
  'sidebar.chats': 'Chats', 'sidebar.rooms': 'Rooms', 'sidebar.search': 'Search', 'sidebar.saved': 'Saved',
  'sidebar.more': 'More', 'sidebar.contacts': 'Contacts', 'sidebar.settings': 'Settings', 'sidebar.admin': 'Admin',
  'sidebar.navigation': 'Main navigation',
}
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string | number>) => {
      const templates: Record<string, string> = {
        'sidebar.badgeUnread': '{{name}}, unread messages', 'sidebar.badgeActivity': '{{name}}, new activity',
        'sidebar.badgeMention': '{{name}}, you were mentioned', 'sidebar.badgeRequests': '{{name}}, contact requests: {{requests}}',
      }
      const template = templates[key]
      return template ? template.replace(/{{(\w+)}}/g, (_, k) => String(vars?.[k])) : LABELS[key] ?? key
    },
    i18n: { language: 'en' },
  }),
}))
vi.mock('@/hooks/usePaneMode', () => ({ usePaneMode: () => paneMode.value }))
vi.mock('@fluux/sdk/react', () => ({ useConnectionStore: (select: (s: { jid: string }) => unknown) => select({ jid: 'me@example.org/phone' }) }))
vi.mock('@fluux/sdk', () => ({ getDomain: (jid: string) => jid.split('@')[1].split('/')[0] }))

const QUIET = { unreadChats: false, roomTone: 'none' as const, roomMention: false, pendingRequests: 0 }

function renderNav(props: Partial<ComponentProps<typeof BottomNav>> = {}, path = '/messages') {
  const onNavigate = vi.fn()
  render(<MemoryRouter initialEntries={[path]}><BottomNav onNavigate={onNavigate} {...QUIET} {...props} /></MemoryRouter>)
  return onNavigate
}

describe('BottomNav (FLM-757: thumb-friendly phone navigation, Saved in the bar)', () => {
  let restore: (() => void) | undefined
  afterEach(() => { restore?.(); restore = undefined; paneMode.value = 'one' })

  it.each([
    ['Chats', 'messages'], ['Rooms', 'rooms'], ['Search', 'search'], ['Saved', 'saved'], ['More', 'more'],
  ])('%s opens the %s view', (label, view) => {
    const onNavigate = renderNav()
    fireEvent.click(screen.getByRole('button', { name: label }))
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(view)
  })

  it('marks the open section as current and no other', () => {
    renderNav({}, '/saved')
    const current = screen.getAllByRole('button').filter((b) => b.getAttribute('aria-current') === 'page')
    expect(current.map((b) => b.getAttribute('data-nav'))).toEqual(['saved'])
  })

  // FLM-757: an edge swipe off a conversation opened from Search shows that list, so its tab is the current one.
  it('marks the list an edge swipe reveals, not the route the conversation sits on', () => {
    renderNav({ current: 'search' }, '/messages/a%40example.org')
    const current = screen.getAllByRole('button').filter((b) => b.getAttribute('aria-current') === 'page')
    expect(current.map((b) => b.getAttribute('data-nav'))).toEqual(['search'])
  })

  it('marks More current on /more', () => {
    renderNav({}, '/more')
    expect(screen.getByRole('button', { name: 'More' }).getAttribute('aria-current')).toBe('page')
  })

  it('shows no dot and plain names when nothing is pending', () => {
    renderNav()
    expect(screen.queryAllByTestId('bottom-nav-dot')).toHaveLength(0)
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Chats', 'Rooms', 'Search', 'Saved', 'More'])
  })

  it('tells assistive technology what each dot means', () => {
    renderNav({ unreadChats: true, roomTone: 'neutral', pendingRequests: 2 })
    const names = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))
    expect(names).toEqual(['Chats, unread messages', 'Rooms, new activity', 'Search', 'Saved', 'More, contact requests: 2'])
    expect(screen.getByRole('button', { name: 'Rooms, new activity' }).querySelector('[data-tone="neutral"]')).not.toBeNull()
  })

  it('shows a red @ dot and a mention name for a room mention', () => {
    renderNav({ roomTone: 'accent', roomMention: true })
    const rooms = screen.getByRole('button', { name: 'Rooms, you were mentioned' })
    expect(rooms.querySelector('[data-tone="strong"] svg')).not.toBeNull()
  })

  it('keeps the red urgency dot but announces activity, not a mention, for notify-all unread', () => {
    renderNav({ roomTone: 'accent', roomMention: false })
    const rooms = screen.getByRole('button', { name: 'Rooms, new activity' })
    expect(rooms.querySelector('[data-tone="strong"]')).not.toBeNull()
    expect(rooms.querySelector('svg + span svg')).toBeNull()
  })

  // FLM-760 proof at 320 px with Greek labels and doubled text: a dot anchored to the full-width
  // pill of the last tab reached past the screen edge. It must hang off the icon, which stays inside the column.
  it('anchors each dot to the icon, not to the full-width selected pill', () => {
    renderNav({ unreadChats: true, roomTone: 'accent', pendingRequests: 1 })
    const dots = screen.getAllByTestId('bottom-nav-dot')
    expect(dots).toHaveLength(3)
    for (const dot of dots) {
      const anchor = dot.parentElement as HTMLElement
      expect(anchor.querySelector(':scope > svg')).not.toBeNull()
      expect(anchor.className).not.toMatch(/w-full/)
      expect(anchor.className).toMatch(/\brelative\b/)
    }
  })

  // FLM-760 native proof at the largest text on iPhone SE: rem-sized icons and dots outgrew the
  // 75 px tab column and pushed the More and Chats dots past the screen edge.
  // Class guard only: jsdom cannot measure layout, so the native After pictures observe the result.
  it('class guard: icon, dots, @ glyph and pill carry fixed CSS pixel size classes, not rem-based ones', () => {
    renderNav({ unreadChats: true, roomTone: 'accent', roomMention: true, pendingRequests: 1 })
    const dots = screen.getAllByTestId('bottom-nav-dot')
    expect(dots).toHaveLength(3)
    for (const dot of dots) {
      expect(dot.className).toMatch(/size-\[\d+px\]/)
      const icon = (dot.parentElement as HTMLElement).querySelector(':scope > svg') as SVGElement
      expect(icon.getAttribute('class')).toMatch(/size-\[24px\]/)
      expect((dot.parentElement!.parentElement as HTMLElement).className).toMatch(/h-\[32px\]/)
    }
    const glyph = dots.find((d) => d.querySelector('svg'))!.querySelector('svg') as SVGElement
    expect(glyph.getAttribute('class')).toMatch(/size-\[10px\]/)
  })

  // FLM-760 native proof at the largest text: five labels broke inside words and the icons sat at
  // different heights. Class guard: labels break a word only when it cannot fit (break-word, not
  // anywhere), scale with the root size up to a share of the width, and the icon pill is top-aligned in every tab.
  it('class guard: tab labels wrap at word boundaries, scale with the root size up to a share of the width and align icons at the top', () => {
    renderNav()
    for (const tab of screen.getAllByRole('button')) {
      expect(tab.className).toMatch(/text-\[length:clamp\(\d+px,[\d.]+rem,[\d.]+vw\)\]/)
      expect(tab.className).toMatch(/\bjustify-start\b/)
      const label = tab.querySelector(':scope > span:last-child') as HTMLElement
      expect(label.className).toContain('[overflow-wrap:break-word]')
      expect(label.className).not.toContain('[overflow-wrap:anywhere]')
    }
  })

  it('is used only on a native phone in the one-pane layout', () => {
    restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    expect(renderHook(() => useBottomNav()).result.current).toBe(true)
    paneMode.value = 'slide-over'
    expect(renderHook(() => useBottomNav()).result.current).toBe(false)
    paneMode.value = 'two'
    expect(renderHook(() => useBottomNav()).result.current).toBe(false)
    paneMode.value = 'one'
    restore()
    restore = setPlatformForTesting({ shell: 'web' })
    expect(renderHook(() => useBottomNav()).result.current).toBe(false)
    restore()
    restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    expect(renderHook(() => useBottomNav()).result.current).toBe(false)
  })
})

describe('MoreList', () => {
  const renderMore = (props: Partial<ComponentProps<typeof MoreList>> = {}) => {
    const onNavigate = vi.fn()
    render(<MoreList onNavigate={onNavigate} isAdmin={false} pendingRequests={0} account={<button type="button">Account row</button>} {...props} />)
    return onNavigate
  }

  it('shows the account row and the server, then Contacts and Settings', () => {
    const onNavigate = renderMore()
    expect(screen.getByTestId('more-server').textContent).toBe('example.org')
    fireEvent.click(screen.getByRole('button', { name: 'Contacts' }))
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(onNavigate.mock.calls).toEqual([['contacts'], ['settings']])
  })

  it('lists Admin only for administrators', () => {
    renderMore()
    expect(screen.queryByRole('button', { name: 'Admin' })).toBeNull()
  })

  it('opens Admin for an administrator and shows pending contact requests', () => {
    const onNavigate = renderMore({ isAdmin: true, pendingRequests: 3 })
    expect(screen.getByRole('button', { name: 'Contacts (3)' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Admin' }))
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith('admin')
  })

  // FLM-760 native proof at 200% text in Greek and Arabic: truncated labels hid the destination name.
  // Class guard: jsdom cannot measure layout and the account is a stub here, so this reads only the wrapper's classes.
  // The Greek and Arabic 200 percent After runs were not taken; native captures cover the default and largest sizes.
  it('class guard: the More wrapper classes release the account row height, fix its avatar and chevron sizes and let its text wrap', () => {
    renderMore()
    const wrapper = document.querySelector('[data-more-row="account"]') as HTMLElement
    expect(wrapper.className).toContain('[&_[data-testid=account-row]]:h-auto')
    expect(wrapper.className).toContain('[&_[data-testid=account-row]]:min-h-12')
    expect(wrapper.className).toContain('[&_[data-testid=account-row]>:first-child]:size-[36px]')
    expect(wrapper.className).toContain('[&_[data-testid=account-row]_.truncate]:whitespace-normal')
    expect(wrapper.className).toContain('[&_[data-testid=account-row]_[data-presence-indicator]]:size-[12px]')
  })

  // The presence size must reach only the indicator the real Avatar draws, not its picture or letter.
  it('class guard: the account wrapper size selector matches the real Avatar presence indicator and nothing else in it', () => {
    renderMore({
      account: (
        <button type="button" data-testid="account-row">
          <Avatar identifier="you@example.org" name="you" presence="online" size="header" fallbackColor="#336699" />
        </button>
      ),
    })
    const wrapper = document.querySelector('[data-more-row="account"]') as HTMLElement
    const hook = wrapper.className.match(/\[&_\[data-testid=account-row\]_(\[[^\]]+\])\]:size-\[12px\]/)![1]
    const matched = wrapper.querySelectorAll(`[data-testid=account-row] ${hook}`)
    expect(matched).toHaveLength(1)
    expect(matched[0].className).toContain('rounded-full')
    expect(matched[0].className).toContain('absolute')
  })

  it('class guard: Contacts, Settings, Admin labels and the server line carry no truncate class and break long words', () => {
    renderMore({ isAdmin: true })
    for (const name of ['Contacts', 'Settings', 'Admin']) {
      const label = screen.getByRole('button', { name }).querySelector('span.flex-1') as HTMLElement
      expect(label.className).not.toMatch(/\btruncate\b/)
      expect(label.className).toMatch(/min-w-0/)
      expect(label.className).toContain('[overflow-wrap:break-word]')
      expect(label.className).not.toContain('[overflow-wrap:anywhere]')
    }
    expect(screen.getByRole('button', { name: 'Contacts' }).className).toContain('px-[12px]')
    expect(screen.getByRole('button', { name: 'Contacts' }).querySelector('svg')!.getAttribute('class')).toContain('size-[20px]')
    expect(screen.getByTestId('more-server').className).not.toMatch(/\btruncate\b/)
    expect(screen.getByTestId('more-server').className).toContain('[overflow-wrap:anywhere]')
  })
})
