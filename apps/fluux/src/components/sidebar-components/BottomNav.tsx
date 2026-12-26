import { useState } from 'react'
import { useLocation } from 'react-router'
import { useTranslation } from 'react-i18next'
import { MessageCircle, Hash, Search, Bookmark, Menu, Users, Settings, Server, ChevronRight } from 'lucide-react'
import { getLocalPart } from '@fluux/sdk'
import { useConnectionStore } from '@fluux/sdk/react'
import { usePaneMode } from '@/hooks/usePaneMode'
import { platform } from '@/platform'
import { useModalStore } from '@/stores/modalStore'
import { Avatar } from '../Avatar'
import { BottomSheet } from '../ui/BottomSheet'
import type { SidebarView } from './types'

/** Views reached from More. The bar marks More as current while one of them is open. */
const MORE_VIEWS: readonly SidebarView[] = ['contacts', 'settings', 'admin']

/**
 * The thumb-reach bottom bar replaces the left rail only on a native phone below the two-pane
 * width. Web, desktop and wider native layouts keep the rail.
 */
export function useBottomNav(): boolean {
  const paneMode = usePaneMode()
  return paneMode === 'one' && platform().shell === 'mobile'
}

interface BottomNavProps {
  onNavigate: (view: SidebarView) => void
  isAdmin: boolean
  unreadChats: boolean
  roomTone: 'none' | 'neutral' | 'accent'
  pendingRequests: number
}

function Dot({ tone, inline = false }: { tone: 'neutral' | 'strong'; inline?: boolean }) {
  return (
    <span
      data-testid="bottom-nav-dot"
      data-tone={tone}
      className={`absolute size-2.5 rounded-full ring-2 ring-fluux-sidebar ${inline ? '-top-0.5 -end-1' : 'top-1.5 start-1/2 ms-2.5'} ${tone === 'neutral' ? 'bg-fluux-gray' : 'bg-fluux-badge-strong'}`}
    />
  )
}

const targetClass = 'relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-[11px] leading-4 transition-colors'

export function BottomNav({ onNavigate, isAdmin, unreadChats, roomTone, pendingRequests }: BottomNavProps) {
  const { t } = useTranslation()
  const { pathname } = useLocation()
  const [moreOpen, setMoreOpen] = useState(false)
  const modalOpen = useModalStore((s) => s.open)
  const jid = useConnectionStore((s) => s.jid)
  const ownAvatar = useConnectionStore((s) => s.ownAvatar)
  const ownNickname = useConnectionStore((s) => s.ownNickname)
  const isActive = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  const moreActive = MORE_VIEWS.some((v) => isActive(`/${v}`))

  const tab = (view: SidebarView, label: string, Icon: typeof Hash, badge?: 'neutral' | 'strong') => {
    const active = isActive(`/${view}`)
    return (
      <button
        key={view}
        type="button"
        data-nav={view}
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        onClick={() => onNavigate(view)}
        className={`${targetClass} ${active ? 'text-fluux-brand font-medium' : 'text-fluux-muted'}`}
      >
        <Icon className="size-6" aria-hidden="true" />
        <span className="truncate max-w-full">{label}</span>
        {badge && <Dot tone={badge} />}
      </button>
    )
  }

  const choose = (view: SidebarView) => {
    setMoreOpen(false)
    onNavigate(view)
  }
  const name = ownNickname || (jid ? getLocalPart(jid) : '')
  const rowClass = 'focus-ring-inset flex min-h-12 w-full items-center gap-3 px-4 py-3 text-start text-fluux-text hover:bg-fluux-hover'

  return (
    <>
      <nav
        aria-label={t('sidebar.navigation')}
        data-testid="bottom-nav"
        data-view={pathname.split('/')[1]}
        className="bottom-nav flex bg-fluux-sidebar border-t border-fluux-bg select-none"
      >
        {tab('messages', t('sidebar.chats'), MessageCircle, unreadChats ? 'strong' : undefined)}
        {tab('rooms', t('sidebar.rooms'), Hash, roomTone === 'none' ? undefined : roomTone === 'accent' ? 'strong' : 'neutral')}
        {tab('search', t('sidebar.search'), Search)}
        {tab('saved', t('sidebar.saved'), Bookmark)}
        <button
          type="button"
          data-nav="more"
          aria-label={pendingRequests > 0 ? `${t('sidebar.more')} (${pendingRequests})` : t('sidebar.more')}
          aria-haspopup="dialog"
          aria-current={moreActive ? 'page' : undefined}
          onClick={() => setMoreOpen(true)}
          className={`${targetClass} ${moreActive ? 'text-fluux-brand font-medium' : 'text-fluux-muted'}`}
        >
          <Menu className="size-6" aria-hidden="true" />
          <span className="truncate max-w-full">{t('sidebar.more')}</span>
          {pendingRequests > 0 && <Dot tone="strong" />}
        </button>
      </nav>

      <BottomSheet open={moreOpen} onClose={() => setMoreOpen(false)} ariaLabel={t('sidebar.more')} panelClassName="pb-safe">
        <div data-testid="more-sheet">
          <button
            type="button"
            data-testid="more-account"
            className={rowClass}
            onClick={() => { setMoreOpen(false); modalOpen('presenceMenu') }}
          >
            <Avatar identifier={jid || ''} name={name || undefined} avatarUrl={ownAvatar || undefined} size="header" fallbackColor="var(--fluux-bg-accent)" />
            <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
            <ChevronRight className="size-4 text-fluux-muted rtl:rotate-180" aria-hidden="true" />
          </button>
          <button type="button" className={rowClass} onClick={() => choose('contacts')}>
            <span className="relative"><Users className="size-5" aria-hidden="true" />{pendingRequests > 0 && <Dot tone="strong" inline />}</span>
            <span className="flex-1 truncate">{pendingRequests > 0 ? `${t('sidebar.contacts')} (${pendingRequests})` : t('sidebar.contacts')}</span>
          </button>
          <button type="button" className={rowClass} onClick={() => choose('settings')}>
            <Settings className="size-5" aria-hidden="true" />
            <span className="flex-1 truncate">{t('sidebar.settings')}</span>
          </button>
          {isAdmin && (
            <button type="button" className={rowClass} onClick={() => choose('admin')}>
              <Server className="size-5" aria-hidden="true" />
              <span className="flex-1 truncate">{t('sidebar.admin')}</span>
            </button>
          )}
        </div>
      </BottomSheet>
    </>
  )
}
