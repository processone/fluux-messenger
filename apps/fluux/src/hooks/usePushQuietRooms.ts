import { useEffect } from 'react'
import { connectionStore, roomStore, rosterStore, resolveNotifyLevel } from '@fluux/sdk'
import { platform } from '@/platform'
import { clearPushQuietRooms, persistPushQuietRooms } from '@/utils/pushQuietRooms'

/**
 * Tells the web push service worker which rooms are Off, so a push received
 * while no Fluux window is open is shown silently and leaves the badge alone.
 */
export function usePushQuietRooms(): void {
  useEffect(() => {
    if (!platform().usesWebPush) return
    let account = connectionStore.getState().jid?.split('/')[0] ?? null
    let shared = ''
    const write = () => {
      const roster = rosterStore.getState()
      if (!account || !roster.isLoaded || roster.accountJid !== account) return
      const rooms = [...roomStore.getState().rooms.values()]
      const known = rooms.map(room => room.jid)
      const quiet = rooms.filter(room => resolveNotifyLevel(room) === 'none').map(room => room.jid).sort()
      const signature = JSON.stringify([account, known.length, quiet])
      if (signature === shared) return
      shared = signature
      void persistPushQuietRooms(known, quiet)
    }
    const unsubscribeConnection = connectionStore.subscribe(() => {
      const next = connectionStore.getState().jid?.split('/')[0] ?? null
      if (next === account) return
      account = next
      shared = ''
      void clearPushQuietRooms()
      write()
    })
    const unsubscribeRooms = roomStore.subscribe(write)
    const unsubscribeRoster = rosterStore.subscribe(write)
    write()
    return () => { unsubscribeConnection(); unsubscribeRooms(); unsubscribeRoster() }
  }, [])
}
