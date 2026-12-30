import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ContactList } from './ContactList'
import type { Contact } from '@fluux/sdk'

vi.mock('@tanstack/react-virtual', () => import('./contactListTestVirtualizer'))

const state = vi.hoisted(() => ({
  entries: [] as string[],
  contacts: new Map<string, Contact>(),
  identities: new Map<string, { name?: string }>(),
  navOptions: null as any,
  onSelectContact: vi.fn(),
  settings: {
    densityMode: 'comfortable' as const,
    contactsGroupByRoster: true,
    collapsedContactGroups: [] as string[],
    setContactsGroupByRoster: vi.fn(),
    toggleContactGroupCollapsed: vi.fn(),
  },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && typeof options.online === 'number' ? `${key}:${options.online}` : key,
    i18n: { language: 'en' },
  }),
}))

vi.mock('@/hooks', () => ({
  useContextMenu: () => ({
    isOpen: false, position: { x: 0, y: 0 }, close: vi.fn(), menuRef: { current: null },
    handleContextMenu: vi.fn(), handleTouchStart: vi.fn(), handleTouchEnd: vi.fn(),
  }),
  useTypeToFocus: () => {},
  useListKeyboardNav: (options: unknown) => {
    state.navOptions = options
    return {
      selectedIndex: -1,
      isKeyboardNav: false,
      getItemProps: () => ({ 'data-selected': false, onMouseEnter: vi.fn(), onMouseMove: vi.fn() }),
      getContainerProps: () => ({}),
    }
  },
}))

vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: (selector: (s: typeof state.settings) => unknown) => selector(state.settings),
}))

vi.mock('@/utils/statusText', () => ({ getTranslatedStatusText: () => '' }))
vi.mock('@/utils/renderLoopDetector', () => ({ detectRenderLoop: () => {} }))
vi.mock('./types', () => ({ useSidebarZone: () => ({ current: null }), ContactTooltipContent: () => null }))
vi.mock('../Avatar', () => ({ Avatar: ({ name }: { name: string }) => <div data-testid="avatar">{name}</div> }))
vi.mock('../Tooltip', () => ({ Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('../RenameContactModal', () => ({ RenameContactModal: () => null }))

vi.mock('@fluux/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fluux/sdk')>()
  return {
    ...actual,
    useContactIdentities: () => state.identities,
    useRosterActions: () => ({ removeContact: vi.fn(), renameContact: vi.fn(async () => {}) }),
    useAdminPermissions: () => ({ isAdmin: false, hasUserCommands: false, canManageUser: () => false }),
    useEvents: () => ({ subscriptionRequests: [], acceptSubscription: vi.fn(), rejectSubscription: vi.fn() }),
    useBlocking: () => ({ blockJid: vi.fn() }),
    rosterStore: { getState: () => ({ contacts: state.contacts }) },
  }
})

vi.mock('@fluux/sdk/react', () => ({
  useConnectionStore: (selector: (s: { status: string }) => unknown) => selector({ status: 'online' }),
  useRosterStore: (selector: (s: { contactSidebarEntries: () => string[]; contacts: Map<string, Contact> }) => unknown) =>
    selector({ contactSidebarEntries: () => state.entries, contacts: state.contacts }),
}))

const makeContact = (jid: string, over: Partial<Contact> = {}): Contact => ({
  jid,
  name: jid.split('@')[0],
  presence: 'online',
  subscription: 'both',
  groups: [],
  ...over,
}) as Contact

const makeFixture = () => {
  const alice = makeContact('alice@example.com', { name: 'Alice', groups: ['Sales'] })
  const bob = makeContact('bob@example.com', { name: 'Bob', groups: ['Engineering', 'Sales'] })
  const carol = makeContact('carol@example.com', { name: 'Carol', groups: ['Engineering'], presence: 'offline' })
  const dave = makeContact('dave@example.com', { name: 'Dave', groups: [], presence: 'offline' })
  state.contacts = new Map([[alice.jid, alice], [bob.jid, bob], [carol.jid, carol], [dave.jid, dave]])
  state.identities = new Map([[alice.jid, { name: 'Alice' }], [bob.jid, { name: 'Bob' }], [carol.jid, { name: 'Carol' }], [dave.jid, { name: 'Dave' }]])
  state.entries = ['online alice@example.com', 'online bob@example.com', 'offline carol@example.com', 'offline dave@example.com']
}

const jids = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-contact-jid]')).map((el) => el.getAttribute('data-contact-jid'))

const groupHeaders = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-roster-group]'))

const headerKeys = (container: HTMLElement) =>
  groupHeaders(container).map((el) => el.getAttribute('data-roster-group'))

beforeEach(() => {
  makeFixture()
  state.navOptions = null
  state.onSelectContact = vi.fn()
  state.settings.contactsGroupByRoster = true
  state.settings.collapsedContactGroups = []
  state.settings.setContactsGroupByRoster = vi.fn()
  state.settings.toggleContactGroupCollapsed = vi.fn()
})

describe('ContactList — roster group grouping', () => {
  it('shows groups alphabetically with Ungrouped last, counts and multi-group contacts', () => {
    const { container } = render(<ContactList onSelectContact={() => {}} />)
    expect(headerKeys(container)).toEqual(['roster:Engineering', 'roster:Sales', 'ungrouped'])
    const headers = groupHeaders(container)
    expect(headers[0].textContent).toContain('Engineering')
    expect(headers[0].textContent).toContain('(2)')
    expect(headers[0].textContent).toContain('contacts.groupOnlineCount:1')
    expect(headers[1].textContent).toContain('contacts.groupOnlineCount:2')
    expect(headers[2].textContent).toContain('contacts.ungrouped')
    expect(headers[2].textContent).toContain('(1)')
    expect(headers[2].textContent).toContain('contacts.groupOnlineCount:0')
    expect(jids(container)).toEqual([
      'bob@example.com', 'carol@example.com',
      'alice@example.com', 'bob@example.com',
      'dave@example.com',
    ])
  })

  it('collapses a group and expands it while searching', () => {
    state.settings.collapsedContactGroups = ['roster:Sales']
    const { container } = render(<ContactList onSelectContact={() => {}} />)
    const sales = container.querySelector<HTMLButtonElement>('button[data-roster-group="roster:Sales"]')!
    expect(sales).toHaveAttribute('aria-expanded', 'false')
    expect(jids(container)).toEqual(['bob@example.com', 'carol@example.com', 'dave@example.com'])
    fireEvent.click(sales)
    expect(state.settings.toggleContactGroupCollapsed).toHaveBeenCalledWith('roster:Sales')
    fireEvent.change(screen.getByPlaceholderText('contacts.searchContacts'), { target: { value: 'alice' } })
    expect(headerKeys(container)).toEqual(['roster:Sales'])
    expect(container.querySelector('button[data-roster-group="roster:Sales"]')).toHaveAttribute('aria-expanded', 'true')
    expect(jids(container)).toEqual(['alice@example.com'])
  })

  it('searches by group label and contact name', () => {
    const { container } = render(<ContactList onSelectContact={() => {}} />)
    const input = screen.getByPlaceholderText('contacts.searchContacts')
    fireEvent.change(input, { target: { value: 'eng' } })
    expect(headerKeys(container)).toEqual(['roster:Engineering'])
    expect(jids(container)).toEqual(['bob@example.com', 'carol@example.com'])
    fireEvent.change(input, { target: { value: 'dave' } })
    expect(headerKeys(container)).toEqual(['ungrouped'])
    expect(jids(container)).toEqual(['dave@example.com'])
    fireEvent.change(input, { target: { value: 'nobody' } })
    expect(headerKeys(container)).toEqual([])
    expect(jids(container)).toEqual([])
  })

  it('toggles grouping with the setting and keeps the flat list when disabled', () => {
    const { container, rerender } = render(<ContactList onSelectContact={() => {}} />)
    fireEvent.click(screen.getByRole('switch', { name: 'contacts.groupByRoster' }))
    expect(state.settings.setContactsGroupByRoster).toHaveBeenCalledWith(false)
    state.settings.contactsGroupByRoster = false
    rerender(<ContactList onSelectContact={() => {}} />)
    expect(headerKeys(container)).toEqual([])
    expect(screen.getByText('contacts.online — 2')).toBeInTheDocument()
    expect(screen.getByText('contacts.offline — 2')).toBeInTheDocument()
    expect(jids(container)).toEqual(['alice@example.com', 'bob@example.com', 'carol@example.com', 'dave@example.com'])
  })

  it('passes unique row keys to keyboard navigation and opens a contact', () => {
    render(<ContactList onSelectContact={state.onSelectContact} />)
    const options = state.navOptions
    expect(options.itemAttribute).toBe('data-contact-key')
    expect(options.items).toHaveLength(5)
    expect(new Set(options.items).size).toBe(5)
    const bobKeys = options.items.filter((key: string) => key.includes('bob@example.com'))
    expect(bobKeys).toHaveLength(2)
    options.onSelect(bobKeys[0])
    expect(state.onSelectContact).toHaveBeenCalledWith(expect.objectContaining({ jid: 'bob@example.com' }))
  })
})
