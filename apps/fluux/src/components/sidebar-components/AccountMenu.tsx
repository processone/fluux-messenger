import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react'
import { getFloatingViewport } from '@/hooks/floatingViewport'
import { useTranslation } from 'react-i18next'
import { useClickOutside, useIsMobileWeb, useAnchoredMenu } from '@/hooks'
import { useCloseOnEscape } from '@/hooks/useCloseOnEscape'
import { platform } from '@/platform'
import { useModalStore } from '@/stores/modalStore'
import { useAdvancedModeStore } from '@/stores/advancedModeStore'
import { usePresence, useConsole, useXMPP, getLocalPart, type PresenceStatus } from '@fluux/sdk'
import { useConnectionStore, useEventsStore } from '@fluux/sdk/react'
import {
  ChevronsUpDown,
  Check,
  LogOut,
  RefreshCw,
  Terminal,
  Info,
  Sparkles,
  Bug,
  Keyboard,
  User,
  X,
  ChevronRight,
  ChevronLeft,
  ExternalLink,
  CircleHelp,
} from 'lucide-react'
import { Avatar } from '../Avatar'
import { SidebarTooltip as Tooltip } from './SidebarTooltip'
import { ModalOverlay } from '../ModalOverlay'
import { TextInput } from '../ui/TextInput'
import { BottomSheet } from '../ui/BottomSheet'
import { DEGRADED_STATUS_GRACE_MS, useConnectionStep } from '../ConnectionStep'
import { PRESENCE_COLORS, REPORT_ISSUE_URL } from '@/constants/ui'
import { markReconnectCancelled } from '@/utils/reconnectIntent'

export { DEGRADED_STATUS_GRACE_MS }

const presenceOptions: { value: Exclude<PresenceStatus, 'offline'>; labelKey: string; color: string }[] = [
  { value: 'online', labelKey: 'presence.online', color: PRESENCE_COLORS.online },
  { value: 'away', labelKey: 'presence.away', color: PRESENCE_COLORS.away },
  { value: 'dnd', labelKey: 'presence.dnd', color: PRESENCE_COLORS.dnd },
]

/** Room kept between the flyout and the window edge. */
const EDGE_GAP = 4

/**
 * The side of the desktop menu where a help flyout of the menu's own width fits inside the
 * window, preferring the side the script reads towards; null when neither side has room.
 * Measured, never assumed: the menu's width follows the text size. The one decision behind
 * both the choice of layout and the flyout's placement.
 */
function flyoutSide(menu: DOMRect, rtl: boolean): 'left' | 'right' | null {
  const usable = getFloatingViewport()
  const right = menu.right + menu.width <= usable.width - EDGE_GAP
  const left = menu.left - menu.width >= (usable.left ?? 0) + EDGE_GAP
  if (rtl) return left ? 'left' : right ? 'right' : null
  return right ? 'right' : left ? 'left' : null
}

/** Selector for every control the arrow keys walk through inside the open menu. */
const ITEM_SELECTOR = '[data-account-item]:not(:disabled)'

interface AccountMenuProps {
  onLogout: (shouldCleanLocalData: boolean, removeOmemoDevice: boolean) => void | Promise<void>
  onOpenProfile: () => void
  onOpenAbout: () => void
  /** Tab-cycling zone ref (the account row is the fourth keyboard area). */
  zoneRef?: React.MutableRefObject<HTMLElement | null>
}

/**
 * ArrowUp/ArrowDown, Home/End and Tab over the enabled items of one menu, wrapping at both
 * ends. Returns false, leaving the event alone, for any other key.
 */
function walkItems(e: React.KeyboardEvent, items: HTMLElement[]): boolean {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab'].includes(e.key) || items.length === 0) return false
  e.preventDefault()
  e.stopPropagation()
  const index = items.indexOf(document.activeElement as HTMLElement)
  let next = index
  if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) next = (index + 1) % items.length
  else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) next = (index - 1 + items.length) % items.length
  else if (e.key === 'Home') next = 0
  else if (e.key === 'End') next = items.length - 1
  items[next].focus()
  return true
}

type StatusTone = 'busy' | 'error' | 'muted'

/**
 * The one line under the account name, resolved once so the row, its tooltip and its
 * spoken name all say the same thing: connection state while degraded, a persistent
 * sign-in alert, otherwise the status message or presence label. Transient states
 * (reconnecting, connecting, verifying) arrive as `step`, already past their grace
 * delay; terminal ones show at once. The retry target is selected as null unless
 * reconnecting, so a healthy row never re-renders on retry churn.
 */
function useAccountStatus(
  step: string | null,
  status: string,
  presenceLabel: string,
  statusMessage: string,
): { text: string; tone: StatusTone } {
  const { t } = useTranslation()
  const current = step ?? (status === 'error' || status === 'disconnected' ? status : null)
  const reconnecting = current === 'reconnecting'
  const reconnectTargetTime = useConnectionStore((s) => reconnecting ? s.reconnectTargetTime : null)
  const reconnectAttempt = useConnectionStore((s) => reconnecting ? s.reconnectAttempt : 0)
  const persistentAlert = useEventsStore((s) => {
    for (let i = s.systemNotifications.length - 1; i >= 0; i--) {
      const n = s.systemNotifications[i]
      if (n.type === 'auth-error' || n.type === 'resource-conflict') return n
    }
    return null
  })
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null)

  useEffect(() => {
    if (!reconnectTargetTime) {
      setSecondsLeft(null)
      return
    }
    const update = () => setSecondsLeft(Math.max(0, Math.ceil((reconnectTargetTime - Date.now()) / 1000)))
    update()
    const interval = setInterval(update, 1000)
    return () => clearInterval(interval)
  }, [reconnectTargetTime])

  if (reconnecting) {
    return {
      tone: 'busy',
      text: secondsLeft !== null
        ? t('status.reconnectingIn', { seconds: secondsLeft, attempt: reconnectAttempt })
        : t('status.reconnecting'),
    }
  }
  if (current === 'verifying') return { tone: 'busy', text: t('status.verifying') }
  if (current === 'connecting') return { tone: 'busy', text: t('status.connecting') }
  if (current === 'error') return { tone: 'error', text: t('status.connectionError') }
  if (current === 'disconnected') return { tone: 'muted', text: t('status.disconnected') }
  if (persistentAlert) return { tone: 'error', text: persistentAlert.title }
  return { tone: 'muted', text: statusMessage || presenceLabel }
}

function AccountStatusLine({ text, tone }: { text: string; tone: StatusTone }) {
  const color = tone === 'busy' ? 'text-fluux-yellow' : tone === 'error' ? 'text-fluux-error' : 'text-fluux-muted'
  return (
    <span className={`flex min-w-0 items-center gap-1 text-xs leading-4 ${color}`}>
      {tone === 'busy' && <RefreshCw className="size-3 animate-spin flex-shrink-0" aria-hidden="true" />}
      <span className="truncate">{text}</span>
    </span>
  )
}

export function AccountMenu({ onLogout, onOpenProfile, onOpenAbout, zoneRef }: AccountMenuProps) {
  const { t } = useTranslation()
  const isOpen = useModalStore((s) => s.presenceMenu)
  const modalOpen = useModalStore((s) => s.open)
  const modalClose = useModalStore((s) => s.close)
  const openShortcutHelp = useCallback(() => modalOpen('shortcutHelp'), [modalOpen])
  const isMobile = useIsMobileWeb()
  const advancedMode = useAdvancedModeStore((s) => s.advancedMode)
  const { toggle: toggleConsole, isOpen: consoleOpen } = useConsole()
  const { client } = useXMPP()
  const { presenceStatus: presenceShow, statusMessage, setPresence } = usePresence()
  const jid = useConnectionStore((s) => s.jid)
  const ownAvatar = useConnectionStore((s) => s.ownAvatar)
  const ownNickname = useConnectionStore((s) => s.ownNickname)
  const status = useConnectionStore((s) => s.status)
  const step = useConnectionStep()

  const [statusInput, setStatusInput] = useState(statusMessage || '')
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false)
  // Help is a flyout beside the menu on desktop, a second
  // page of the sheet on a phone.
  const [helpOpen, setHelpOpen] = useState(false)
  const [helpPos, setHelpPos] = useState<{ left: number; top: number } | null>(null)
  const helpRowRef = useRef<HTMLButtonElement>(null)
  const helpMenuRef = useRef<HTMLDivElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  // Set by a keyboard opening so the flyout takes focus in the commit that mounts it.
  const focusFlyoutOnOpen = useRef(false)
  // Bumped on resize so the measurements below run again.
  const [viewport, setViewport] = useState(0)
  const [eraseFor, setEraseFor] = useState<string | null>(null)
  const desktop = platform().shell === 'desktop'
  const [cleanLocalData, setCleanLocalData] = useState(() => localStorage.getItem('xmpp-remember-me') !== 'true')
  const removeDevice = desktop && cleanLocalData && !!jid && eraseFor === jid

  const wrapperRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const sheetBodyRef = useRef<HTMLDivElement>(null)
  const menu = useAnchoredMenu(isOpen && !isMobile, { direction: 'up' })
  const rowRef = useRef<HTMLButtonElement | null>(null)
  // Help and info is a second page of the menu itself on a phone, and also in a desktop window
  // too narrow for a second panel on either side of the menu. `viewport` re-renders on resize.
  const [noRoomBesideMenu, setNoRoomBesideMenu] = useState(false)
  const helpAsPage = isMobile || noRoomBesideMenu

  // The row is both the menu's anchor and the account Tab zone.
  const setTrigger = useCallback(
    (el: HTMLButtonElement | null) => {
      rowRef.current = el
      // The anchored-menu hook measures its trigger through this ref object.
      ;(menu.triggerRef as React.MutableRefObject<HTMLElement | null>).current = el
      if (zoneRef) zoneRef.current = el
    },
    [menu.triggerRef, zoneRef],
  )

  const name = ownNickname || (jid ? getLocalPart(jid) : '')
  const currentOption = presenceOptions.find((p) => p.value === presenceShow) || presenceOptions[0]
  const presenceLabel = t(currentOption.labelKey)
  // Presence can only change on a live connection; the rest of the menu (log out) stays available.
  const connected = status === 'online'
  const line = useAccountStatus(step, status, presenceLabel, statusMessage || '')
  const showCancel = step === 'reconnecting'

  // The console is an advanced-only surface: close it if the flag turns off while open.
  useEffect(() => {
    if (!advancedMode && consoleOpen) toggleConsole()
  }, [advancedMode, consoleOpen, toggleConsole])

  useEffect(() => {
    setStatusInput(statusMessage || '')
  }, [statusMessage])

  const close = useCallback(
    (restoreFocus = false) => {
      setHelpOpen(false)
      modalClose('presenceMenu')
      if (restoreFocus) rowRef.current?.focus()
    },
    [modalClose],
  )
  useClickOutside(wrapperRef, () => close(), isOpen && !isMobile)
  // Escape closes the menu when it is the overlay on top and goes no further (see useCloseOnEscape).
  // The phone sheet handles its own Escape.
  useCloseOnEscape(() => close(true), isOpen && !isMobile)

  // Escape closes the flyout first: it opens after the menu, so it is the overlay on top.
  const helpFlyoutOpen = isOpen && !helpAsPage && helpOpen
  const closeHelpFlyout = useCallback(() => {
    setHelpOpen(false)
    helpRowRef.current?.focus()
  }, [])
  // On the desktop help page Escape also goes back, to the help row.
  useCloseOnEscape(closeHelpFlyout, isOpen && !isMobile && helpOpen)

  // The menu can also be closed from outside (Alt+Y, a modal opening): start the next
  // opening on the main page.
  useEffect(() => {
    if (!isOpen) setHelpOpen(false)
  }, [isOpen])

  // In a right-to-left script the flyout opens on the left, so the keys that open and close it swap.
  // Read from the wrapper, which stays mounted when the help row is replaced by the Back page.
  const isRtl = () => !!wrapperRef.current && getComputedStyle(wrapperRef.current).direction === 'rtl'

  // A resize can move the menu or shrink the room beside it: re-place the flyout then.
  useEffect(() => {
    if (!isOpen || isMobile) return
    const onResize = () => setViewport((n) => n + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [isOpen, isMobile])

  // Whether a flyout fits beside the menu; if not, Help & info is a page of the menu instead.
  // The menu's own position is a dependency because the menu moves first when the window changes.
  useLayoutEffect(() => {
    if (!isOpen || isMobile) return
    const rect = menu.menuRef.current?.getBoundingClientRect()
    if (rect) setNoRoomBesideMenu(flyoutSide(rect, isRtl()) === null)
  }, [isOpen, isMobile, menu.menuRef, menu.position.x, menu.position.y, viewport])

  // When a resize swaps flyout and page under focus, the focused control unmounts: hand focus
  // to its replacement so the next key stays in the menu.
  const helpAsPageBefore = useRef(helpAsPage)
  useLayoutEffect(() => {
    const swapped = helpAsPageBefore.current !== helpAsPage
    helpAsPageBefore.current = helpAsPage
    if (!swapped || !isOpen || isMobile || !helpOpen) return
    // React may reuse the focused button for its replacement (same position and type), so
    // focus can sit on a control that now means something else: reset it unless it left the menu.
    const active = document.activeElement
    const inMenu = menu.menuRef.current?.contains(active) || helpMenuRef.current?.contains(active)
    if (active && active !== document.body && !inMenu) return
    ;(helpAsPage ? backRef.current : helpMenuRef.current?.querySelector<HTMLElement>(ITEM_SELECTOR))?.focus()
  }, [helpAsPage, isOpen, isMobile, helpOpen, menu.menuRef])

  // Place the flyout flush against the menu's side, level with its row, inside the viewport:
  // on the side the script reads towards, or the other when that side lacks room. The menu's
  // own position is a dependency because the menu moves first when the window changes.
  useLayoutEffect(() => {
    if (!helpFlyoutOpen) {
      setHelpPos(null)
      return
    }
    const menuRect = menu.menuRef.current?.getBoundingClientRect()
    const flyout = helpMenuRef.current
    if (!menuRect || !flyout) return
    const { height } = flyout.getBoundingClientRect()
    const usable = getFloatingViewport()
    setHelpPos({
      left: flyoutSide(menuRect, isRtl()) === 'left' ? menuRect.left - menuRect.width : menuRect.right,
      top: Math.max(EDGE_GAP + (usable.top ?? 0), Math.min(menuRect.top, usable.height - height - EDGE_GAP)),
    })
    // Keyboard opening focuses the first item in this same commit, so an immediate key lands in the flyout.
    if (focusFlyoutOnOpen.current) {
      focusFlyoutOnOpen.current = false
      flyout.querySelector<HTMLElement>(ITEM_SELECTOR)?.focus()
    }
  }, [helpFlyoutOpen, menu.menuRef, menu.position.x, menu.position.y, viewport])

  const getMenuEl = useCallback(
    () => (isMobile ? sheetBodyRef.current : menu.menuRef.current),
    [isMobile, menu.menuRef],
  )

  // Move focus as the menu mounts, before a later frame could steal it from the status field.
  useLayoutEffect(() => {
    if (!isOpen) return
    const el = getMenuEl()
    const checked = el?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)')
    ;(checked ?? el?.querySelector<HTMLElement>(ITEM_SELECTOR))?.focus()
  }, [isOpen, getMenuEl])

  // Moving between the sheet's two pages keeps focus inside the sheet: the back row on the
  // help page, the help row when returning.
  const sheetPageMounted = useRef(false)
  useLayoutEffect(() => {
    if (!isOpen || !helpAsPage) {
      sheetPageMounted.current = false
      return
    }
    if (!sheetPageMounted.current) {
      sheetPageMounted.current = true
      return
    }
    ;(helpOpen ? backRef.current : helpRowRef.current)?.focus()
  }, [helpOpen, isOpen, helpAsPage])

  // Opening without a pointer moves focus in: the parent's key handler keeps Tab and arrows to
  // its own rows, so a flyout left unfocused could not be reached.
  const openHelpWithFocus = () => {
    if (helpFlyoutOpen) {
      // Hover already opened it: the flyout is mounted, so focus its first item now.
      helpMenuRef.current?.querySelector<HTMLElement>(ITEM_SELECTOR)?.focus()
      return
    }
    // A flyout mounted here takes focus in its own commit; the help page takes it on its Back
    // row through the page effect.
    focusFlyoutOnOpen.current = !helpAsPage
    setHelpOpen(true)
  }

  const openHelpByKey = (e: React.KeyboardEvent) => {
    if (isMobile) return
    if (e.key === (isRtl() ? 'ArrowLeft' : 'ArrowRight') || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      openHelpWithFocus()
    }
  }

  const handleHelpFlyoutKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === (isRtl() ? 'ArrowRight' : 'ArrowLeft')) {
      e.preventDefault()
      e.stopPropagation()
      closeHelpFlyout()
      return
    }
    walkItems(e, Array.from(helpMenuRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []))
  }

  const handleMenuKeyDown = (e: React.KeyboardEvent) => {
    // The phone sheet's own focus trap already wraps Tab; handling it again would skip an item.
    if (e.key === 'Tab' && isMobile) return
    if (helpOpen && helpAsPage && !isMobile && e.key === (isRtl() ? 'ArrowRight' : 'ArrowLeft')) {
      e.preventDefault()
      e.stopPropagation()
      setHelpOpen(false)
      return
    }
    // Typing in the status field keeps Home/End for the caret.
    if (e.target === inputRef.current && (e.key === 'Home' || e.key === 'End')) return
    walkItems(e, Array.from(getMenuEl()?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []))
  }

  const choosePresence = (value: Exclude<PresenceStatus, 'offline'>) => {
    setPresence(value, statusMessage || undefined)
    close(true)
  }

  const submitStatus = (e: React.FormEvent) => {
    e.preventDefault()
    if (presenceShow !== 'offline') setPresence(presenceShow, statusInput.trim() || undefined)
    close(true)
  }

  const clearStatus = () => {
    if (presenceShow !== 'offline') setPresence(presenceShow, undefined)
    setStatusInput('')
  }

  const rowPad = isMobile ? 'py-3 min-h-11' : 'py-2'
  const itemClass = `focus-ring-inset w-full px-3 ${rowPad} flex items-center gap-3 text-start text-fluux-text hover:bg-fluux-brand hover:text-fluux-text-on-accent focus-visible:bg-fluux-hover transition-colors disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-fluux-text`
  const run = (fn: () => void) => () => {
    close()
    fn()
  }

  const helpItems = (
    <>
      <button type="button" role="menuitem" data-account-item onClick={() => {
        close(true)
        modalOpen('changelog')
      }} className={itemClass}>
        <Sparkles className="size-4 flex-shrink-0" aria-hidden="true" />
        <span className="truncate">{t('menu.whatsNew')}</span>
      </button>
      {!isMobile && (
        <button type="button" role="menuitem" data-account-item onClick={run(openShortcutHelp)} className={itemClass}>
          <Keyboard className="size-4 flex-shrink-0" aria-hidden="true" />
          <span className="truncate">{t('menu.keyboardShortcuts')}</span>
        </button>
      )}
      <a
        href={REPORT_ISSUE_URL}
        target="_blank"
        rel="noopener noreferrer"
        role="menuitem"
        data-account-item
        onClick={() => close()}
        className={itemClass}
      >
        <Bug className="size-4 flex-shrink-0" aria-hidden="true" />
        <span className="flex-1 min-w-0 truncate">{t('menu.reportIssue')}</span>
        <ExternalLink className="size-3.5 flex-shrink-0 text-fluux-muted" aria-hidden="true" />
      </a>
      {!isMobile && advancedMode && (
        <button type="button" role="menuitem" data-account-item onClick={run(toggleConsole)} className={itemClass}>
          <Terminal className="size-4 flex-shrink-0" aria-hidden="true" />
          <span className="truncate">{consoleOpen ? t('menu.hideConsole') : t('menu.showConsole')}</span>
        </button>
      )}
    </>
  )

  const helpRow = (
    <button
      type="button"
      ref={helpRowRef}
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={helpOpen}
      data-account-item
      data-help-row
      // detail 0 is an activation with no pointer behind it, as assistive technology sends.
      onClick={(e) => (e.detail === 0 ? openHelpWithFocus() : setHelpOpen(true))}
      onMouseEnter={() => !helpAsPage && setHelpOpen(true)}
      onKeyDown={openHelpByKey}
      className={itemClass}
    >
      <CircleHelp className="size-4 flex-shrink-0" aria-hidden="true" />
      <span className="flex-1 min-w-0 truncate">{t('menu.helpAndInfo')}</span>
      <ChevronRight className="size-4 flex-shrink-0 opacity-70 rtl:rotate-180" aria-hidden="true" />
    </button>
  )

  const backRow = (
    <button
      type="button"
      ref={backRef}
      role="menuitem"
      data-account-item
      onClick={() => setHelpOpen(false)}
      className={itemClass}
    >
      <ChevronLeft className="size-4 flex-shrink-0 rtl:rotate-180" aria-hidden="true" />
      <span className="truncate">{t('common.back')}</span>
    </button>
  )

  const helpPage = (
    <>
      {backRow}
      <div className="my-1 border-t border-fluux-hover" role="separator" />
      {helpItems}
    </>
  )

  const menuBody = (
    <>
      {helpRow}
      <button type="button" role="menuitem" data-account-item onClick={run(onOpenAbout)} className={itemClass}>
        <Info className="size-4 flex-shrink-0" aria-hidden="true" />
        <span className="truncate">{t('menu.about')}</span>
      </button>

      <div className="my-1 border-t border-fluux-hover" role="separator" />

      <div role="group" aria-label={presenceLabel}>
        {presenceOptions.map((option) => (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={presenceShow === option.value}
            key={option.value}
            data-account-item
            disabled={!connected}
            onClick={() => choosePresence(option.value)}
            className={itemClass}
          >
            <span className={`size-2.5 rounded-full flex-shrink-0 ${option.color}`} aria-hidden="true" />
            <span className="flex-1 min-w-0 truncate">{t(option.labelKey)}</span>
            {presenceShow === option.value && <Check className="size-4 text-fluux-green flex-shrink-0" aria-hidden="true" />}
          </button>
        ))}
      </div>

      <div className="my-1 border-t border-fluux-hover" role="separator" />

      <form onSubmit={submitStatus} className="px-3 py-2">
        <label className="text-xs text-fluux-muted mb-1.5 block" htmlFor="account-status-input">
          {t('presence.statusMessage')}
        </label>
        <TextInput
          id="account-status-input"
          ref={inputRef}
          type="text"
          data-account-item
          disabled={!connected}
          value={statusInput}
          onChange={(e) => setStatusInput(e.target.value)}
          placeholder={t('presence.statusPlaceholder')}
          maxLength={100}
          className="w-full min-w-0 px-2 py-1.5 text-sm bg-fluux-sidebar text-fluux-text rounded border border-fluux-hover placeholder:text-fluux-muted"
        />
        <div className="flex gap-2 mt-2">
          <button
            type="submit"
            data-account-item
            disabled={!connected}
            className={`flex-1 px-2 ${isMobile ? 'py-2.5' : 'py-1'} text-xs bg-fluux-brand text-fluux-text-on-accent rounded hover:bg-fluux-brand/80 transition-colors disabled:opacity-50`}
          >
            {t('common.save')}
          </button>
          {statusMessage && (
            <button
              type="button"
              data-account-item
              disabled={!connected}
              onClick={clearStatus}
              className={`px-2 ${isMobile ? 'py-2.5' : 'py-1'} text-xs text-fluux-muted hover:text-fluux-text rounded hover:bg-fluux-hover transition-colors disabled:opacity-50`}
            >
              {t('common.clear')}
            </button>
          )}
        </div>
      </form>

      <div className="my-1 border-t border-fluux-hover" role="separator" />

      <button type="button" role="menuitem" data-account-item onClick={run(onOpenProfile)} className={itemClass}>
        <User className="size-4 flex-shrink-0" aria-hidden="true" />
        <span className="truncate">{t('sidebar.viewProfile')}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-account-item
        onClick={run(() => { setEraseFor(null); setShowLogoutConfirm(true) })}
        className={`focus-ring-inset w-full px-3 ${rowPad} flex items-center gap-3 text-start text-fluux-error hover:bg-fluux-red hover:text-white focus-visible:bg-fluux-hover transition-colors`}
      >
        <LogOut className="size-4 flex-shrink-0" aria-hidden="true" />
        <span className="truncate">{t('menu.logOut')}</span>
      </button>
    </>
  )

  const rowTooltip = `${name} · ${line.text}`
  const rowLabel = `${name}, ${line.text}`

  return (
    <>
      <div className="relative flex items-center gap-1 min-w-0" ref={wrapperRef}>
        <div className="min-w-0 flex-1">
          <Tooltip content={rowTooltip} position="top" disabled={isOpen} className="min-w-0 block">
            <button
              type="button"
              ref={setTrigger}
              aria-label={rowLabel}
              aria-haspopup="menu"
              aria-expanded={isOpen}
              data-testid="account-row"
              onClick={() => (isOpen ? close() : modalOpen('presenceMenu'))}
              className="focus-ring flex h-12 w-full min-w-0 items-center gap-2.5 rounded-lg px-1.5 text-start hover:bg-fluux-hover transition-colors"
            >
              <Avatar
                identifier={jid || ''}
                name={name || undefined}
                avatarUrl={ownAvatar || undefined}
                size="header"
                presence={connected ? presenceShow : 'offline'}
                fallbackColor="var(--fluux-bg-accent)"
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium leading-5 text-fluux-text">{name}</span>
                <AccountStatusLine text={line.text} tone={line.tone} />
              </span>
              <ChevronsUpDown className="size-4 flex-shrink-0 text-fluux-muted" aria-hidden="true" />
            </button>
          </Tooltip>
        </div>

        {showCancel && (
          <Tooltip content={t('status.cancelReconnection')} position="top">
            <button
              type="button"
              onClick={() => {
                markReconnectCancelled()
                client.cancelReconnect()
              }}
              aria-label={t('status.cancelReconnection')}
              className="focus-ring flex size-8 flex-shrink-0 items-center justify-center rounded text-fluux-muted hover:text-fluux-error hover:bg-fluux-hover"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </Tooltip>
        )}

        {isOpen && !isMobile && (
          <div
            ref={menu.menuRef}
            role="menu"
            aria-label={helpOpen && helpAsPage ? t('menu.helpAndInfo') : name}
            onKeyDown={handleMenuKeyDown}
            onMouseOver={(e) => {
              // Pointing at any row but the help row dismisses a hover-opened flyout.
              if (!helpFlyoutOpen || (e.target as HTMLElement).closest('[data-help-row]')) return
              // A flyout item may own keyboard focus: hand it back before the flyout unmounts.
              if (helpMenuRef.current?.contains(document.activeElement)) helpRowRef.current?.focus()
              setHelpOpen(false)
            }}
            style={{ left: menu.position.x, top: menu.position.y }}
            className="fixed w-64 max-w-[calc(100vw-1rem)] max-h-[calc(100vh-1rem)] overflow-y-auto fluux-popover rounded-lg py-1 z-50 outline-none"
          >
            {helpOpen && helpAsPage ? helpPage : menuBody}
          </div>
        )}

        {helpFlyoutOpen && (
          <div
            ref={helpMenuRef}
            role="menu"
            aria-label={t('menu.helpAndInfo')}
            onKeyDown={handleHelpFlyoutKeyDown}
            style={{ left: helpPos?.left ?? 0, top: helpPos?.top ?? 0, opacity: helpPos ? 1 : 0 }}
            className="fixed w-64 max-w-[calc(100vw-1rem)] max-h-[calc(100vh-1rem)] overflow-y-auto fluux-popover rounded-lg py-1 z-50 outline-none"
          >
            {helpItems}
          </div>
        )}
      </div>

      <BottomSheet open={isOpen && isMobile} onClose={() => close(true)} ariaLabel={name}>
        <div
          ref={sheetBodyRef}
          role="menu"
          aria-label={helpOpen ? t('menu.helpAndInfo') : name}
          onKeyDown={handleMenuKeyDown}
        >
          {helpOpen ? helpPage : menuBody}
        </div>
      </BottomSheet>

      {showLogoutConfirm && (
        <ModalOverlay onClose={() => setShowLogoutConfirm(false)} width={desktop ? "max-w-sm" : "max-w-xs"} panelClassName="overflow-y-auto">
          {({ close: closeConfirm }) => (
            <div className="p-6 text-center">
              <LogOut className="size-12 mx-auto mb-4 text-fluux-muted" />
              <h3 className="text-lg font-semibold text-fluux-text mb-2">{t('menu.logOut')}</h3>
              <p className="text-fluux-muted text-sm mb-4">{t('menu.logoutConfirm')}</p>
              <label className="flex items-center gap-2 text-sm text-fluux-text cursor-pointer mb-6">
                <input
                  type="checkbox"
                  checked={cleanLocalData}
                  onChange={(e) => {
                    setCleanLocalData(e.target.checked)
                    setEraseFor(null)
                  }}
                  aria-describedby={desktop && cleanLocalData ? 'logout-omemo-warning' : undefined}
                  className="size-4 rounded border border-fluux-border bg-fluux-bg
                             checked:bg-fluux-brand checked:border-fluux-brand"
                />
                {t('menu.cleanLocalData')}
              </label>
              {desktop && cleanLocalData && (
                <div className="-mt-3 mb-5 space-y-3 text-start text-sm">
                  <label className="flex items-start gap-2 text-fluux-text cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0 rounded accent-fluux-red"
                      checked={removeDevice}
                      disabled={!jid || status !== 'online'}
                      aria-describedby="logout-omemo-warning"
                      onChange={(e) => setEraseFor(e.target.checked ? jid : null)}
                    />
                    {t('menu.removeOmemoDevice')}
                  </label>
                  <p id="logout-omemo-warning" role="status" className="text-fluux-muted">
                    {removeDevice ? t('settings.encryption.omemo.eraseWarning') : t('menu.omemoCacheWarning')}
                  </p>
                </div>
              )}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={closeConfirm}
                  className="flex-1 px-4 py-2 text-fluux-text bg-fluux-hover rounded hover:bg-fluux-hover/80 transition-colors"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowLogoutConfirm(false)
                    void onLogout(cleanLocalData, removeDevice)
                  }}
                  disabled={removeDevice && status !== 'online'}
                  className="flex-1 px-4 py-2 text-white disabled:opacity-50 bg-fluux-red rounded hover:bg-fluux-red/80 transition-colors"
                >
                  {t('menu.disconnect')}
                </button>
              </div>
            </div>
          )}
        </ModalOverlay>
      )}
    </>
  )
}
