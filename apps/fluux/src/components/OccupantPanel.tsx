/**
 * Panel showing room occupants grouped by role.
 *
 * Features:
 * - Groups occupants by role (moderator, participant, visitor)
 * - Groups multiple connections from same bare JID together
 * - Shows affiliation badges (owner, admin, member)
 * - Shows XEP-0317 hats with consistent colors
 * - Shows contact avatars for known roster contacts
 * - Right-click context menu: private message, copy JID, ignore, user info
 */
import { useState, useRef, useMemo, memo, type MouseEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useTranslation } from 'react-i18next'
import type { Room, RoomOccupant, ContactIdentity, RoomAffiliation, RoomRole } from '@fluux/sdk'
import { getPresenceFromShow, getBareJid, generateConsistentColorHexSync, canKick, canBan, getAvailableAffiliations, getAvailableRoles } from '@fluux/sdk'
import { useRoomActions } from '@fluux/sdk'
import { useConnectionStore, useIgnoreStore } from '@fluux/sdk/react'
import { ignoreStore, type IgnoredUser } from '@fluux/sdk/stores'
import { Avatar } from './Avatar'
import { NickText } from './NickText'
import { Tooltip } from './Tooltip'
import { MenuButton, MenuDivider } from './sidebar-components/SidebarListMenu'
import { useContextMenu, useTheme } from '@/hooks'
import { auroraSenderColor, nickColorSeed } from '@/utils/senderColor'
import { bestTextColor } from '@/utils/contrastColor'
import { useToastStore } from '@/stores/toastStore'
import { getTranslatedShowText } from '@/utils/presence'
import { detectRenderLoop } from '@/utils/renderLoopDetector'
import { groupOccupantsByRole, type GroupedOccupant } from '@/utils/occupantGrouping'
import { OccupantModerationModal } from './OccupantModerationModal'
import { UserInfoPopover } from './conversation/UserInfoPopover'
import { Shield, Crown, UserCheck, X, ArrowLeft, MessageCircle, EyeOff, User, Settings, Ear, ChevronRight, ChevronDown } from 'lucide-react'

export interface OccupantPanelProps {
  room: Room
  contactsByJid: Map<string, ContactIdentity>
  ownAvatar?: string | null
  onClose: (event: MouseEvent<HTMLButtonElement>) => void
  onStartChat?: (jid: string) => void
  /** Start a private "whisper" (XEP-0045 §7.5) with an occupant by nick */
  onWhisper?: (nick: string) => void
  onShowProfile?: (jid: string) => void
  /** When true, renders as full-screen view with back arrow instead of inline sidebar */
  fullScreen?: boolean
}

// Stable empty array for useIgnoreStore selector to prevent infinite re-render loops
const EMPTY_IGNORED_ARRAY: IgnoredUser[] = []

// Keep short offline lists visible; larger lists need an explicit expansion so
// affiliated accounts do not overwhelm the people currently in the room.
const OFFLINE_MEMBERS_EXPANDED_LIMIT = 10

// Affiliation badge — pure mapping from affiliation to a small icon. Module-level so
// the memoized OccupantRow can use it without recreating a closure per render.
function getAffiliationBadge(affiliation: string, t: (key: string) => string) {
  switch (affiliation) {
    case 'owner':
      return <span className="shrink-0 flex items-center text-fluux-yellow" title={t('rooms.affiliationOwner')}><Crown className="size-3" /></span>
    case 'admin':
      return <span className="shrink-0 flex items-center text-fluux-brand" title={t('rooms.affiliationAdmin')}><Shield className="size-3" /></span>
    case 'member':
      return <span className="shrink-0 flex items-center text-fluux-muted" title={t('rooms.affiliationMember')}><UserCheck className="size-3" /></span>
    default:
      return null
  }
}

interface OccupantRowProps {
  group: GroupedOccupant
  roomJid: string
  roomNickname: string
  ownAvatar?: string | null
  forceOffline: boolean
  isDark: boolean
  contactsByJid: Map<string, ContactIdentity>
  ignored: boolean
  onContextMenu: (group: GroupedOccupant, e: React.MouseEvent) => void
  onTouchStart: (group: GroupedOccupant, e: React.TouchEvent) => void
  onTouchEnd: (e: React.TouchEvent) => void
  onTouchMove: (e: React.TouchEvent) => void
  onTouchCancel: (e: React.TouchEvent) => void
}

/**
 * One occupant row (a bare-JID group of connections), memoized so a presence/occupant
 * event re-renders ONLY the changed row, not the whole list. `roomStore.addOccupant`
 * replaces the occupants Map but keeps unchanged occupants' object refs, so the
 * connection-by-reference comparison below bails for every row except the one whose
 * occupant object actually changed. All other props are kept reference-stable by the
 * parent (callbacks via a lazy ref; `contactsByJid` from a memoized map).
 */
function occupantRowPropsEqual(prev: OccupantRowProps, next: OccupantRowProps): boolean {
  const pc = prev.group.connections
  const nc = next.group.connections
  if (pc.length !== nc.length) return false
  for (let i = 0; i < pc.length; i++) {
    if (pc[i] !== nc[i]) return false // occupant object ref changed → this row changed
  }
  return (
    prev.roomJid === next.roomJid &&
    prev.roomNickname === next.roomNickname &&
    prev.ownAvatar === next.ownAvatar &&
    prev.forceOffline === next.forceOffline &&
    prev.isDark === next.isDark &&
    prev.contactsByJid === next.contactsByJid &&
    prev.ignored === next.ignored &&
    prev.onContextMenu === next.onContextMenu &&
    prev.onTouchStart === next.onTouchStart &&
    prev.onTouchEnd === next.onTouchEnd &&
    prev.onTouchMove === next.onTouchMove &&
    prev.onTouchCancel === next.onTouchCancel
  )
}

const OccupantRow = memo(function OccupantRow({
  group,
  roomJid,
  roomNickname,
  ownAvatar,
  forceOffline,
  isDark,
  contactsByJid,
  ignored,
  onContextMenu,
  onTouchStart,
  onTouchEnd,
  onTouchMove,
  onTouchCancel,
}: OccupantRowProps) {
  const { t } = useTranslation()
  const primaryOccupant = group.connections[0]
  const hasMultipleConnections = group.connections.length > 1
  const isMe = group.connections.some(conn => conn.nick === roomNickname)

  // Per-person hue: same deterministic color the message list uses for this nick,
  // keyed on primaryNick + isDark. Derived as a plain string — memo still bails for
  // unchanged rows; when isDark flips all rows correctly re-render.
  const identityColor = isMe
    ? undefined
    : auroraSenderColor(
        nickColorSeed({ occupantId: primaryOccupant.occupantId, bareJid: group.bareJid, nick: group.primaryNick }),
        isDark,
      )
  const nameColor = isMe ? 'var(--fluux-text-self)' : identityColor!

  // Get occupant avatar from XEP-0398 or fall back to contact avatar
  const occupantAvatar = group.connections.find(c => c.avatar)?.avatar
  const contact = group.bareJid ? contactsByJid.get(group.bareJid) : undefined
  const contactAvatar = contact?.avatar
  const displayAvatar = occupantAvatar || contactAvatar

  // Build tooltip showing all nicks if multiple connections
  const tooltip = hasMultipleConnections
    ? `${group.connections.map(c => c.nick).join(', ')} (${group.connections.length} ${t('rooms.connections')})`
    : getOccupantTooltip(primaryOccupant, t, forceOffline)

  // Collect all unique hats from all connections
  const allHats = new Map<string, { uri: string; title: string; hue?: number }>()
  for (const conn of group.connections) {
    conn.hats?.forEach(hat => {
      if (!allHats.has(hat.uri)) {
        allHats.set(hat.uri, hat)
      }
    })
  }

  // Get highest affiliation from all connections
  const affiliationPriority: Record<string, number> = { owner: 0, admin: 1, member: 2, outcast: 3, none: 4 }
  const bestAffiliation = group.connections.reduce((best, conn) => {
    const bestPriority = affiliationPriority[best] ?? 5
    const connPriority = affiliationPriority[conn.affiliation] ?? 5
    return connPriority < bestPriority ? conn.affiliation : best
  }, 'none' as string)

  return (
    <Tooltip
      content={tooltip || ''}
      position="left"
      disabled={!tooltip}
      className="block"
    >
      <div
        onContextMenu={(e) => onContextMenu(group, e)}
        onTouchStart={(e) => onTouchStart(group, e)}
        onTouchEnd={onTouchEnd}
        onTouchMove={onTouchMove}
        onTouchCancel={onTouchCancel}
        className={`px-4 py-1.5 flex items-center gap-2 hover:bg-fluux-message-hover transition-colors cursor-default touch-menu-row
                   ${isMe ? 'bg-fluux-brand/10' : ''}
                   ${ignored ? 'opacity-40' : ''}`}
      >
        {/* Avatar with best presence (XEP-0398 occupant avatar or roster contact avatar) */}
        <Avatar
          identifier={group.primaryNick}
          name={group.primaryNick}
          avatarUrl={isMe ? (ownAvatar || undefined) : displayAvatar}
          size="sm"
          presence={getPresenceFromShow(group.bestPresence)}
          presenceBorderColor="border-fluux-chat"
          presenceHalo
          fallbackColor={isMe ? 'var(--fluux-bg-accent)' : identityColor}
          fallbackTextColor={isMe ? undefined : bestTextColor(identityColor!)}
          forceOffline={forceOffline}
        />

        {/* Clip the docked nickname separately from its bounded edge markers so
            padding cannot hide the invisible-character warning. */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 lg:gap-0.5">
            {isMe ? (
              <span className="min-w-0 lg:min-w-[3rem] truncate lg:flex lg:items-baseline lg:overflow-visible text-sm font-semibold" style={{ color: nameColor }}>
                <NickText nick={group.primaryNick} truncateAtDesktop />
                <span className="text-fluux-muted font-normal lg:ms-1 lg:truncate"> {t('rooms.you')}</span>
              </span>
            ) : (
              <UserInfoPopover
                contact={group.bareJid ? contactsByJid.get(group.bareJid) : undefined}
                jid={group.bareJid}
                occupantJid={`${roomJid}/${group.primaryNick}`}
                role={primaryOccupant.role}
                affiliation={bestAffiliation as RoomAffiliation}
                className="min-w-0 lg:min-w-[3rem]"
              >
                <span className="block truncate lg:flex lg:items-baseline lg:overflow-visible text-sm" style={{ color: nameColor }}>
                  <NickText nick={group.primaryNick} truncateAtDesktop />
                </span>
              </UserInfoPopover>
            )}
            {/* Connection count badge */}
            {hasMultipleConnections && (
              <span className="shrink-0 flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-medium rounded-full bg-fluux-muted/20 text-fluux-muted">
                ×{group.connections.length}
              </span>
            )}
            {getAffiliationBadge(bestAffiliation, t)}
            {/* Ignored indicator */}
            {ignored && (
              <EyeOff className="size-3 shrink-0 text-fluux-muted" />
            )}
            {/* Compact docks reserve the name budget for identity markers; hats move
                into the existing overflow tooltip instead of competing with them. */}
            {(() => {
              const hats = Array.from(allHats.values())
              const MAX_INLINE = 3
              const visible = hats.slice(0, MAX_INLINE)
              const overflow = hats.slice(MAX_INLINE, MAX_INLINE + 9)
              const overflowGroups = [
                { hats: overflow, className: 'inline-flex shrink-0 lg:hidden lg:@[16rem]/members:inline-flex', triggerMode: 'hover' as const },
                { hats: hats.slice(0, MAX_INLINE + 9), className: 'hidden shrink-0 lg:inline-flex lg:@[16rem]/members:hidden', triggerMode: 'click' as const },
              ]
              return (
                <>
                  {visible.map((hat) => (
                    <span
                      key={hat.uri}
                      className="min-w-0 truncate px-1.5 py-0.5 text-[10px] font-medium rounded lg:hidden lg:@[16rem]/members:block"
                      style={getHatColors(hat)}
                    >
                      {hat.title}
                    </span>
                  ))}
                  {overflowGroups.map(({ hats: extraHats, className, triggerMode }) => extraHats.length > 0 && (
                    <Tooltip
                      key={className}
                      triggerMode={triggerMode}
                      triggerLabel={triggerMode === 'click' ? `${t('rooms.settings.fields.enableHats')} (${extraHats.length})` : undefined}
                      content={
                        <div className="flex flex-col gap-1">
                          {extraHats.map((hat) => (
                            <span
                              key={hat.uri}
                              className="px-1.5 py-0.5 text-[10px] font-medium rounded inline-block"
                              style={getHatColors(hat)}
                            >
                              {hat.title}
                            </span>
                          ))}
                        </div>
                      }
                      position="top"
                      delay={300}
                      className={className}
                    >
                      <span className="shrink-0 px-1.5 py-0.5 text-[10px] font-medium rounded bg-fluux-muted/20 text-fluux-muted cursor-default">
                        +{extraHats.length}
                      </span>
                    </Tooltip>
                  ))}
                </>
              )
            })()}
          </div>
          {/* Show bare JID if available */}
          {group.bareJid && (
            <p className="text-xs text-fluux-muted truncate">{group.bareJid}</p>
          )}
        </div>
      </div>
    </Tooltip>
  )
}, occupantRowPropsEqual)

export function OccupantPanel({
  room,
  contactsByJid,
  ownAvatar,
  onClose,
  onStartChat,
  onWhisper,
  onShowProfile,
  fullScreen = false,
}: OccupantPanelProps) {
  detectRenderLoop('OccupantPanel')
  const { t } = useTranslation()
  const { isDark } = useTheme()
  const connectionStatus = useConnectionStore((s) => s.status)
  const forceOffline = connectionStatus !== 'online'
  const ignoredForRoom = useIgnoreStore((s) => s.ignoredUsers[room.jid] ?? EMPTY_IGNORED_ARRAY)

  // Context menu state
  const menu = useContextMenu()
  const [menuTarget, setMenuTarget] = useState<GroupedOccupant | null>(null)

  // Reference-STABLE row callbacks for the memoized OccupantRow. They must not be
  // recreated each render or the memo would no-op (it compares them by reference).
  // Lazy-init + a "latest" ref keeps the function identities fixed while still reading
  // the current menu/nickname (the compiler-proof pattern, NOT useCallback).
  const rowCtxRef = useRef({ menu, setMenuTarget, roomNickname: room.nickname })
  rowCtxRef.current = { menu, setMenuTarget, roomNickname: room.nickname }
  const rowHandlersRef = useRef<{
    onContextMenu: (group: GroupedOccupant, e: React.MouseEvent) => void
    onTouchStart: (group: GroupedOccupant, e: React.TouchEvent) => void
    onTouchEnd: (e: React.TouchEvent) => void
    onTouchMove: (e: React.TouchEvent) => void
    onTouchCancel: (e: React.TouchEvent) => void
  } | null>(null)
  if (!rowHandlersRef.current) {
    rowHandlersRef.current = {
      onContextMenu: (group, e) => {
        const { menu, setMenuTarget, roomNickname } = rowCtxRef.current
        if (group.connections.some(conn => conn.nick === roomNickname)) {
          e.preventDefault() // no occupant menu for self, but still suppress the browser menu
          return
        }
        setMenuTarget(group)
        menu.handleContextMenu(e)
      },
      onTouchStart: (group, e) => {
        const { menu, setMenuTarget, roomNickname } = rowCtxRef.current
        if (group.connections.some(conn => conn.nick === roomNickname)) return
        setMenuTarget(group)
        menu.handleTouchStart(e)
      },
      onTouchEnd: () => rowCtxRef.current.menu.handleTouchEnd(),
      onTouchMove: () => rowCtxRef.current.menu.handleTouchEnd(),
      onTouchCancel: () => rowCtxRef.current.menu.handleTouchEnd(),
    }
  }
  const rowHandlers = rowHandlersRef.current

  // Non-memoized rows (e.g. hidden-ignored synthetic rows) delegate to the same logic.
  const handleOccupantContextMenu = (e: React.MouseEvent, group: GroupedOccupant) => rowHandlers.onContextMenu(group, e)
  const handleOccupantTouchStart = (e: React.TouchEvent, group: GroupedOccupant) => rowHandlers.onTouchStart(group, e)

  /** Get the best stable identifier for an occupant group */
  const getOccupantIdentifier = (group: GroupedOccupant): string => {
    // Priority: occupantId (XEP-0421) > bareJid > nick
    const occupantId = group.connections.find(c => c.occupantId)?.occupantId
    if (occupantId) return occupantId
    if (group.bareJid) return group.bareJid
    return group.primaryNick
  }

  /** Check if a grouped occupant is ignored */
  const isOccupantIgnored = (group: GroupedOccupant): boolean => {
    const identifier = getOccupantIdentifier(group)
    return ignoredForRoom.some(u => u.identifier === identifier)
  }

  const handleToggleIgnore = (group: GroupedOccupant) => {
    const identifier = getOccupantIdentifier(group)
    if (ignoreStore.getState().isIgnored(room.jid, identifier)) {
      ignoreStore.getState().removeIgnored(room.jid, identifier)
    } else {
      const user: IgnoredUser = {
        identifier,
        displayName: group.primaryNick,
        jid: group.bareJid,
      }
      ignoreStore.getState().addIgnored(room.jid, user)
    }
    menu.close()
  }

  const handleStartChat = (jid: string) => {
    onStartChat?.(jid)
    menu.close()
  }

  const handleShowProfile = (jid: string) => {
    onShowProfile?.(jid)
    menu.close()
  }

  // Moderation actions
  const { setAffiliation, setRole } = useRoomActions()
  const addToast = useToastStore((s) => s.addToast)
  const [moderationTarget, setModerationTarget] = useState<GroupedOccupant | null>(null)

  const selfOccupant = room.nickname ? room.occupants.get(room.nickname) : undefined
  const selfAffiliation: RoomAffiliation = selfOccupant?.affiliation ?? 'none'
  const selfRole: RoomRole = selfOccupant?.role ?? 'none'

  const handleSetRole = async (nick: string, role: RoomRole) => {
    try {
      await setRole(room.jid, nick, role)
      addToast('success', t('rooms.roleChanged'))
    } catch {
      addToast('error', t('rooms.roleError'))
    }
  }

  const handleSetAffiliation = async (jid: string, aff: RoomAffiliation) => {
    try {
      await setAffiliation(room.jid, jid, aff)
      addToast('success', t('rooms.affiliationChanged'))
    } catch {
      addToast('error', t('rooms.affiliationError'))
    }
  }

  const handleKick = async (nick: string, reason?: string) => {
    try {
      await setRole(room.jid, nick, 'none', reason)
      addToast('success', t('rooms.roleChanged'))
    } catch {
      addToast('error', t('rooms.kickError'))
    }
  }

  const handleBan = async (jid: string, reason?: string) => {
    try {
      await setAffiliation(room.jid, jid, 'outcast', reason)
      addToast('success', t('rooms.affiliationChanged'))
    } catch {
      addToast('error', t('rooms.banError'))
    }
  }

  // Sort + group occupants by role (and by bare JID within each role). Memoized on the
  // occupants Map ref so a parent re-render (message activity, menu / connection state)
  // does NOT redo the O(n log n) work when the occupants are unchanged.
  const groupedOccupants = useMemo(() => groupOccupantsByRole(room.occupants), [room.occupants])

  // Affiliated members not currently online as occupants. Memoized on occupants +
  // member list so it is not recomputed on unrelated re-renders.
  const offlineMembers = useMemo(() => {
    if (!room.affiliatedMembers || room.affiliatedMembers.length === 0) return []

    // Collect all online JIDs and nicks from occupants
    const onlineJids = new Set<string>()
    const onlineNicks = new Set<string>()
    for (const occupant of room.occupants.values()) {
      if (occupant.jid) onlineJids.add(getBareJid(occupant.jid))
      onlineNicks.add(occupant.nick)
    }

    // Filter to members not currently online (check by bare JID, fall back to nick).
    // A cached member address can name a device, which may differ from the one online.
    return room.affiliatedMembers.filter(member => {
      if (onlineJids.has(getBareJid(member.jid))) return false
      if (member.nick && onlineNicks.has(member.nick)) return false
      return true
    }).sort((a, b) => {
      const nameA = a.nick || a.jid
      const nameB = b.nick || b.jid
      return nameA.localeCompare(nameB)
    })
  }, [room.affiliatedMembers, room.occupants])

  const [offlineDisclosure, setOfflineDisclosure] = useState<{ roomJid: string; expanded: boolean } | null>(null)
  const offlineExpanded = offlineDisclosure?.roomJid === room.jid
    ? offlineDisclosure.expanded
    : offlineMembers.length <= OFFLINE_MEMBERS_EXPANDED_LIMIT

  // Ignored users not already visible as online occupants or offline members.
  const hiddenIgnoredUsers = useMemo(() => {
    if (ignoredForRoom.length === 0) return []

    // Collect all identifiers visible in the occupant list
    const visibleIdentifiers = new Set<string>()
    for (const occupant of room.occupants.values()) {
      if (occupant.occupantId) visibleIdentifiers.add(occupant.occupantId)
      if (occupant.jid) visibleIdentifiers.add(getBareJid(occupant.jid))
      visibleIdentifiers.add(occupant.nick)
    }
    // Also collect offline member JIDs and nicks
    for (const member of offlineMembers) {
      visibleIdentifiers.add(member.jid)
      if (member.nick) visibleIdentifiers.add(member.nick)
    }

    return ignoredForRoom.filter(u => !visibleIdentifiers.has(u.identifier))
  }, [ignoredForRoom, room.occupants, offlineMembers])

  const getRoleLabel = (role: string) => {
    switch (role) {
      case 'moderator': return t('rooms.moderators')
      case 'participant': return t('rooms.participants')
      case 'visitor': return t('rooms.visitors')
      default: return t('rooms.others')
    }
  }

  const getRoleIcon = (role: string) => {
    switch (role) {
      case 'moderator': return <Shield className="size-3" />
      case 'participant': return <UserCheck className="size-3" />
      default: return null
    }
  }

  // Discriminated union of every renderable row across the three sections. Defined here so
  // the offline/ignored variants can borrow the element types of the memos above.
  type PanelItem =
    | { type: 'role-header'; key: string; role: string; count: number }
    | { type: 'occupant'; key: string; group: GroupedOccupant }
    | { type: 'offline-header'; key: string; count: number }
    | { type: 'offline'; key: string; member: (typeof offlineMembers)[number] }
    | { type: 'ignored-header'; key: string; count: number }
    | { type: 'ignored'; key: string; ignoredUser: (typeof hiddenIgnoredUsers)[number] }

  // Flatten the three sections (online-by-role, offline members, hidden-ignored) into a
  // single discriminated-union list so the whole panel can be windowed by one virtualizer.
  // Memoized on the three section sources so unrelated re-renders don't rebuild it.
  const items = useMemo<PanelItem[]>(() => {
    const list: PanelItem[] = []
    for (const { role, occupants } of groupedOccupants) {
      list.push({ type: 'role-header', key: `role:${role}`, role, count: occupants.length })
      for (const group of occupants) {
        list.push({ type: 'occupant', key: group.bareJid || group.primaryNick, group })
      }
    }
    if (offlineMembers.length > 0) {
      list.push({ type: 'offline-header', key: 'offline-header', count: offlineMembers.length })
      for (const member of offlineExpanded ? offlineMembers : []) {
        list.push({ type: 'offline', key: `offline:${member.jid}`, member })
      }
    }
    if (hiddenIgnoredUsers.length > 0) {
      list.push({ type: 'ignored-header', key: 'ignored-header', count: hiddenIgnoredUsers.length })
      for (const ignoredUser of hiddenIgnoredUsers) {
        list.push({ type: 'ignored', key: `ignored:${ignoredUser.identifier}`, ignoredUser })
      }
    }
    return list
  }, [groupedOccupants, offlineMembers, offlineExpanded, hiddenIgnoredUsers])

  const scrollRef = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 44,
    overscan: 12,
  })

  // Render one flattened item. NOT memoized — it must close over the current handlers,
  // props and translations so the rows behave exactly as the un-virtualized version did.
  const renderItem = (item: PanelItem): React.ReactNode => {
    switch (item.type) {
      case 'role-header':
        return (
          <div className="px-4 pt-3 pb-1 mt-1 border-t border-[color:var(--fluux-surface-divider)] flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.09em] text-fluux-muted">
            {getRoleIcon(item.role)}
            <span style={{ fontFamily: 'var(--fluux-font-display)' }}>{getRoleLabel(item.role)}</span>
            <span className="text-fluux-brand">{item.count}</span>
          </div>
        )
      case 'occupant':
        return (
          <OccupantRow
            group={item.group}
            roomJid={room.jid}
            roomNickname={room.nickname}
            ownAvatar={ownAvatar}
            forceOffline={forceOffline}
            isDark={isDark}
            contactsByJid={contactsByJid}
            ignored={isOccupantIgnored(item.group)}
            onContextMenu={rowHandlers.onContextMenu}
            onTouchStart={rowHandlers.onTouchStart}
            onTouchEnd={rowHandlers.onTouchEnd}
            onTouchMove={rowHandlers.onTouchMove}
            onTouchCancel={rowHandlers.onTouchCancel}
          />
        )
      case 'offline-header':
        return (
          <button
            type="button"
            aria-expanded={offlineExpanded}
            onClick={() => setOfflineDisclosure({ roomJid: room.jid, expanded: !offlineExpanded })}
            className="focus-ring-inset w-full min-h-11 px-4 py-2 mt-1 border-t border-[color:var(--fluux-surface-divider)] flex items-center gap-2 text-start text-[11px] font-semibold uppercase tracking-[0.09em] text-fluux-muted hover:bg-fluux-message-hover"
          >
            {offlineExpanded
              ? <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
              : <ChevronRight aria-hidden="true" className="size-3 shrink-0 rtl-mirror" />}
            <span style={{ fontFamily: 'var(--fluux-font-display)' }}>{t('rooms.offlineMembers')}</span>
            <span className="text-fluux-brand">{item.count}</span>
          </button>
        )
      case 'offline': {
        const member = item.member
        const contact = contactsByJid.get(member.jid)
        const displayName = member.nick || contact?.name || member.jid
        return (
          <Tooltip
            content={`${t(`rooms.${member.affiliation}`)} · ${member.jid}`}
            position="left"
            className="block"
          >
            <div className="px-4 py-1.5 flex items-center gap-2 hover:bg-fluux-message-hover transition-colors cursor-default touch-menu-row opacity-60">
              <Avatar
                identifier={displayName}
                name={displayName}
                avatarUrl={contact?.avatar}
                size="sm"
                presence="offline"
                presenceBorderColor="border-fluux-chat"
              />
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 truncate text-sm text-fluux-text">
                    {displayName}
                  </span>
                  {getAffiliationBadge(member.affiliation, t)}
                  <span className="shrink-0 text-[10px] text-fluux-muted">{t(`rooms.${member.affiliation}`)}</span>
                </div>
                <p className="text-xs text-fluux-muted truncate">{member.jid}</p>
              </div>
            </div>
          </Tooltip>
        )
      }
      case 'ignored-header':
        return (
          <div className="px-4 pt-3 pb-1 mt-1 border-t border-[color:var(--fluux-surface-divider)] flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.09em] text-fluux-muted">
            <EyeOff className="size-3" />
            <span style={{ fontFamily: 'var(--fluux-font-display)' }}>{t('rooms.ignoredUsers')}</span>
            <span className="text-fluux-brand">{item.count}</span>
          </div>
        )
      case 'ignored': {
        const ignoredUser = item.ignoredUser
        const displayName = ignoredUser.displayName
        // Determine if identifier is an occupantId (not a JID or nick)
        const isOccupantId = ignoredUser.identifier !== ignoredUser.jid && ignoredUser.identifier !== displayName
        const syntheticGroup: GroupedOccupant = {
          bareJid: ignoredUser.jid,
          connections: [{
            nick: displayName,
            affiliation: 'none',
            role: 'none',
            occupantId: isOccupantId ? ignoredUser.identifier : undefined,
          } as RoomOccupant],
          primaryNick: displayName,
        }
        return (
          <Tooltip
            content={ignoredUser.jid || ignoredUser.displayName}
            position="left"
            className="block"
          >
            <div
              onContextMenu={(e) => handleOccupantContextMenu(e, syntheticGroup)}
              onTouchStart={(e) => handleOccupantTouchStart(e, syntheticGroup)}
              onTouchEnd={menu.handleTouchEnd}
              onTouchMove={menu.handleTouchEnd}
              onTouchCancel={menu.handleTouchEnd}
              className="px-4 py-1.5 flex items-center gap-2 hover:bg-fluux-message-hover transition-colors cursor-default touch-menu-row opacity-40"
            >
              <Avatar
                identifier={displayName}
                name={displayName}
                size="sm"
                presence="offline"
                presenceBorderColor="border-fluux-chat"
              />
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 truncate text-sm text-fluux-text">
                    {displayName}
                  </span>
                  <EyeOff className="size-3 shrink-0 text-fluux-muted" />
                </div>
                {ignoredUser.jid && (
                  <p className="text-xs text-fluux-muted truncate">{ignoredUser.jid}</p>
                )}
              </div>
            </div>
          </Tooltip>
        )
      }
    }
  }

  return (
    <div className={`${fullScreen ? 'w-full h-full' : 'w-64 lg:w-full border-s border-fluux-bg'} flex flex-col bg-fluux-chat`}>
      {/* Panel header */}
      <div className="h-14 px-4 flex items-center justify-between border-b border-fluux-bg">
        {fullScreen ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded hover:bg-fluux-hover text-fluux-muted hover:text-fluux-text transition-colors"
            >
              <ArrowLeft className="size-5 rtl-mirror" />
            </button>
            <h3 className="type-view-title text-fluux-text">{t('rooms.members')}</h3>
          </div>
        ) : (
          <>
            <h3 className="type-view-title text-fluux-text">{t('rooms.members')}</h3>
            <Tooltip content={t('rooms.closePanel')} position="left">
              <button
                type="button"
                data-room-members-close
                onClick={onClose}
                aria-label={t('rooms.closePanel')}
                className="p-1 rounded hover:bg-fluux-hover text-fluux-muted hover:text-fluux-text transition-colors tap-target"
              >
                <X className="size-4" />
              </button>
            </Tooltip>
          </>
        )}
      </div>

      {/* Occupant list — windowed: all three sections are flattened into `items` and
          only the visible slice is mounted (see the `items` memo + virtualizer above). */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto">
        {items.length === 0 ? (
          <div className="px-4 py-8 text-center text-fluux-muted text-sm">
            {t('rooms.noMembersInRoom')}
          </div>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
            {virtualizer.getVirtualItems().map((virtualRow) => (
              <div
                key={items[virtualRow.index].key}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                {renderItem(items[virtualRow.index])}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Context menu */}
      {menu.isOpen && menuTarget && (
        <div
          ref={menu.menuRef}
          // Measure at the final width before clamping. Opt out of transitions so
          // reduced motion cannot leave WebKit hit-testing the unclamped position.
          className="fixed fluux-popover rounded-lg py-1 z-50 min-w-40 w-max max-w-[calc(100vw-1rem)] transition-none"
          style={{ left: menu.position.x, top: menu.position.y }}
        >
          {/* Private message */}
          {menuTarget.bareJid && (
            <MenuButton
              onClick={() => handleStartChat(menuTarget.bareJid!)}
              icon={<MessageCircle className="size-4" />}
              label={t('rooms.sendPrivateMessage')}
            />
          )}
          {/* Whisper (in-room private message) */}
          {onWhisper && (
            <MenuButton
              onClick={() => { onWhisper(menuTarget.primaryNick); menu.close() }}
              icon={<Ear className="size-4" />}
              label={t('rooms.whisper')}
            />
          )}
          {/* Ignore / Stop ignoring */}
          <MenuButton
            onClick={() => handleToggleIgnore(menuTarget)}
            icon={<EyeOff className="size-4" />}
            label={isOccupantIgnored(menuTarget) ? t('rooms.stopIgnoring') : t('rooms.ignoreUser')}
          />
          {/* User info */}
          {menuTarget.bareJid && (
            <MenuButton
              onClick={() => handleShowProfile(menuTarget.bareJid!)}
              icon={<User className="size-4" />}
              label={t('rooms.userInfo')}
            />
          )}

          {/* --- Moderation: single "Manage" button --- */}
          {(() => {
            const targetOccupant = menuTarget.connections[0]
            const targetAff = targetOccupant.affiliation
            const targetRole = targetOccupant.role

            const availableRoles = getAvailableRoles(selfRole, selfAffiliation, targetRole, targetAff)
            const availableAffs = menuTarget.bareJid
              ? getAvailableAffiliations(selfAffiliation, targetAff)
              : []
            const showKick = canKick(selfRole, selfAffiliation, targetAff)
            const showBan = menuTarget.bareJid && canBan(selfAffiliation, targetAff)
            const hasModActions = showKick || showBan || availableRoles.length > 0 || availableAffs.length > 0

            if (!hasModActions) return null

            return (
              <>
                <MenuDivider />
                <MenuButton
                  onClick={() => {
                    setModerationTarget(menuTarget)
                    menu.close()
                  }}
                  icon={<Settings className="size-4" />}
                  label={t('rooms.manageOccupant')}
                />
              </>
            )
          })()}
        </div>
      )}

      {/* Occupant moderation modal */}
      {moderationTarget && (() => {
        const target = moderationTarget.connections[0]
        const occupantAvatar = moderationTarget.connections.find(c => c.avatar)?.avatar
        const contact = moderationTarget.bareJid ? contactsByJid.get(moderationTarget.bareJid) : undefined
        return (
          <OccupantModerationModal
            occupant={{
              nick: moderationTarget.primaryNick,
              bareJid: moderationTarget.bareJid,
              role: target.role,
              affiliation: target.affiliation,
              avatar: occupantAvatar || contact?.avatar,
            }}
            selfRole={selfRole}
            selfAffiliation={selfAffiliation}
            onSetRole={handleSetRole}
            onSetAffiliation={handleSetAffiliation}
            onKick={handleKick}
            onBan={handleBan}
            onClose={() => setModerationTarget(null)}
          />
        )
      })()}
    </div>
  )
}

// Helper functions

/**
 * Generate unified tooltip text for room occupant (status, role, affiliation, hats)
 */
function getOccupantTooltip(
  occupant: RoomOccupant | undefined,
  t: (key: string) => string,
  forceOffline: boolean
): string | undefined {
  if (!occupant) return undefined

  const parts: string[] = []

  // Status (online, away, dnd, etc.)
  const status = getTranslatedShowText(occupant.show, t, forceOffline)
  parts.push(status)

  // Role (moderator only - participant/visitor are default)
  if (occupant.role === 'moderator') {
    parts.push(t('rooms.moderator'))
  }

  // Affiliation (owner, admin, member - not "none")
  if (occupant.affiliation && occupant.affiliation !== 'none') {
    const affiliationKey = `rooms.${occupant.affiliation}`
    parts.push(t(affiliationKey))
  }

  // Hats (XEP-0317)
  if (occupant.hats && occupant.hats.length > 0) {
    const hatTitles = occupant.hats.map(hat => hat.title).join(', ')
    parts.push(hatTitles)
  }

  return parts.join(' · ')
}

/**
 * Generate hat colors from URI using XEP-0392 consistent color
 */
function getHatColors(hat: { uri: string; hue?: number }) {
  if (hat.hue !== undefined) {
    // Use server-provided hue: light background, dark text
    return {
      backgroundColor: `hsl(${hat.hue}, 50%, 85%)`,
      color: `hsl(${hat.hue}, 70%, 25%)`,
    }
  }
  // Generate consistent colors from hat URI: light background, dark text
  const bgColor = generateConsistentColorHexSync(hat.uri, { saturation: 50, lightness: 85 })
  const textColor = generateConsistentColorHexSync(hat.uri, { saturation: 70, lightness: 25 })
  return {
    backgroundColor: bgColor,
    color: textColor,
  }
}
