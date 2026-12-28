import { useLocation } from 'react-router'
import { useTranslation } from 'react-i18next'
import { MessageCircle, Hash, Search, Bookmark, Menu, Users, Settings, Server, ChevronRight, AtSign } from 'lucide-react'
import { getDomain } from '@fluux/sdk'
import { useConnectionStore } from '@fluux/sdk/react'
import { usePaneMode } from '@/hooks/usePaneMode'
import { platform } from '@/platform'
import type { SidebarView } from './types'

/** The bar shows only on top-level lists, so More is current only on its own list. */
const MORE_VIEWS: readonly SidebarView[] = ['more']

/**
 * The thumb-reach bottom bar replaces the left rail only on a native phone in the one-pane
 * layout. Web, desktop, wider native layouts and the landscape beside-or-slide-over layouts keep
 * the rail.
 */
export function useBottomNav(): boolean {
  const paneMode = usePaneMode()
  return paneMode === 'one' && platform().shell === 'mobile'
}

interface BottomNavProps {
  /** The list the bar marks selected; defaults to the route's, and follows the list an edge swipe reveals. */
  current?: SidebarView
  onNavigate: (view: SidebarView) => void
  unreadChats: boolean
  roomTone: 'none' | 'neutral' | 'accent'
  /** A mention exists; the tone alone also covers notify-all activity, which is not one. */
  roomMention: boolean
  pendingRequests: number
}

type Tone = 'neutral' | 'strong'

function Dot({ tone, inline = false, mention = false }: { tone: Tone; inline?: boolean; mention?: boolean }) {
  return (
    <span
      data-testid="bottom-nav-dot"
      data-tone={tone}
      aria-hidden="true"
      className={`absolute flex items-center justify-center rounded-full ring-2 ring-fluux-sidebar ${mention ? 'size-[14px] text-white' : 'size-[10px]'} ${inline ? '-top-0.5 -end-1' : 'top-0.5 start-1/2 ms-2'} ${tone === 'neutral' ? 'bg-fluux-gray' : 'bg-fluux-badge-strong'}`}
    >
      {mention && <AtSign className="size-[10px]" strokeWidth={3} />}
    </span>
  )
}

export function BottomNav({ current, onNavigate, unreadChats, roomTone, roomMention, pendingRequests }: BottomNavProps) {
  const { t } = useTranslation()
  const { pathname } = useLocation()
  const view = current ?? pathname.split('/')[1]
  const isActive = (prefix: string) => view === prefix.slice(1)
  const moreActive = MORE_VIEWS.some((v) => isActive(`/${v}`))

  const target = (
    view: SidebarView, label: string, Icon: typeof Hash, active: boolean,
    opts: { badge?: { tone: Tone; mention?: boolean }; name?: string } = {},
  ) => (
    <button
      key={view}
      type="button"
      data-nav={view}
      aria-label={opts.name ?? label}
      aria-current={active ? 'page' : undefined}
      onClick={() => onNavigate(view)}
      className={`relative flex min-h-[48px] min-w-0 flex-1 basis-0 flex-col items-center justify-start gap-0.5 px-0 py-1 text-center text-[length:clamp(11px,0.75rem,5.4vw)] leading-[1.15] transition-colors ${active ? 'text-fluux-brand font-medium' : 'text-fluux-muted'}`}
    >
      <span className={`relative flex h-[32px] w-full max-w-14 items-center justify-center rounded-full transition-colors ${active ? 'bg-fluux-brand/15' : ''}`}>
        <span className="relative flex">
          <Icon className="size-[24px]" aria-hidden="true" />
          {opts.badge && <Dot tone={opts.badge.tone} mention={opts.badge.mention} inline />}
        </span>
      </span>
      <span className="max-w-full min-w-0 [overflow-wrap:break-word]" aria-hidden="true">{label}</span>
    </button>
  )

  const chats = t('sidebar.chats')
  const rooms = t('sidebar.rooms')
  const more = t('sidebar.more')
  return (
    <nav
      data-bottom-nav
      aria-label={t('sidebar.navigation')}
      data-testid="bottom-nav"
      data-view={view}
      className="bottom-nav flex bg-fluux-sidebar border-t border-fluux-bg select-none"
    >
      {target('messages', chats, MessageCircle, isActive('/messages'), unreadChats
        ? { badge: { tone: 'strong' }, name: t('sidebar.badgeUnread', { name: chats }) } : {})}
      {target('rooms', rooms, Hash, isActive('/rooms'), roomTone === 'none' ? {} : {
        badge: { tone: roomTone === 'accent' ? 'strong' : 'neutral', mention: roomMention },
        name: t(roomMention ? 'sidebar.badgeMention' : 'sidebar.badgeActivity', { name: rooms }),
      })}
      {target('search', t('sidebar.search'), Search, isActive('/search'))}
      {target('saved', t('sidebar.saved'), Bookmark, isActive('/saved'))}
      {target('more', more, Menu, moreActive, pendingRequests > 0
        ? { badge: { tone: 'strong' }, name: t('sidebar.badgeRequests', { name: more, requests: pendingRequests }) } : {})}
    </nav>
  )
}

interface MoreListProps {
  onNavigate: (view: SidebarView) => void
  isAdmin: boolean
  pendingRequests: number
  /** The existing account row, with its status line and Cancel reconnection. */
  account: React.ReactNode
}

/**
 * Releases the shared account row's fixed height, icon and text clipping inside More only, so the
 * name and status wrap at large text. Its avatar, presence dot and chevron, and the Contacts, Settings
 * and Admin rows' icons, padding and gaps, keep CSS-pixel sizes: rem-sized, they took the row's whole
 * width at the largest text, leaving the name one letter and the dot covering the avatar.
 */
const ACCOUNT_WRAP = [
  'px-1',
  '[&_[data-testid=account-row]]:h-auto [&_[data-testid=account-row]]:min-h-12 [&_[data-testid=account-row]]:py-1',
  '[&_[data-testid=account-row]>:first-child]:size-[36px] [&_[data-testid=account-row]>:first-child]:shrink-0',
  '[&_[data-testid=account-row]>svg]:size-[16px]',
  '[&_[data-testid=account-row]_[data-presence-indicator]]:size-[12px]',
  '[&_[data-testid=account-row]_.truncate]:overflow-visible [&_[data-testid=account-row]_.truncate]:whitespace-normal [&_[data-testid=account-row]_.truncate]:[overflow-wrap:anywhere]',
].join(' ')

/** The phone's More list: the account and the destinations that have no tab. */
export function MoreList({ onNavigate, isAdmin, pendingRequests, account }: MoreListProps) {
  const { t } = useTranslation()
  const jid = useConnectionStore((s) => s.jid)
  const server = jid ? getDomain(jid) : ''
  const row = 'focus-ring-inset flex min-h-12 w-full items-center gap-[12px] rounded-lg px-[12px] py-[12px] text-start text-fluux-text hover:bg-fluux-hover'
  return (
    <div data-testid="more-list" data-more-list className="flex flex-col gap-1 p-1">
      <div className={ACCOUNT_WRAP} data-more-row="account">{account}</div>
      {server && <p className="px-4 pb-2 text-xs text-fluux-muted [overflow-wrap:anywhere]" data-testid="more-server">{server}</p>}
      <button type="button" className={row} data-more-row="contacts" onClick={() => onNavigate('contacts')}>
        <span className="relative shrink-0"><Users className="size-[20px]" aria-hidden="true" />{pendingRequests > 0 && <Dot tone="strong" inline />}</span>
        <span className="min-w-0 flex-1 [overflow-wrap:break-word]">{pendingRequests > 0 ? `${t('sidebar.contacts')} (${pendingRequests})` : t('sidebar.contacts')}</span>
        <ChevronRight className="size-[16px] shrink-0 text-fluux-muted rtl:rotate-180" aria-hidden="true" />
      </button>
      <button type="button" className={row} data-more-row="settings" onClick={() => onNavigate('settings')}>
        <Settings className="size-[20px]" aria-hidden="true" />
        <span className="min-w-0 flex-1 [overflow-wrap:break-word]">{t('sidebar.settings')}</span>
        <ChevronRight className="size-[16px] shrink-0 text-fluux-muted rtl:rotate-180" aria-hidden="true" />
      </button>
      {isAdmin && (
        <button type="button" className={row} data-more-row="admin" onClick={() => onNavigate('admin')}>
          <Server className="size-[20px]" aria-hidden="true" />
          <span className="min-w-0 flex-1 [overflow-wrap:break-word]">{t('sidebar.admin')}</span>
          <ChevronRight className="size-[16px] shrink-0 text-fluux-muted rtl:rotate-180" aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
