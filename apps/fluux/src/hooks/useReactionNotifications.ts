import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useXMPP } from '@fluux/sdk'
import { chatStore, roomStore, connectionStore, getBareJid, getLocalPart } from '@fluux/sdk'
import { findMessageById, refusesUnauthenticatedSignal } from '@fluux/sdk'
import { getMessage, getMessageByStanzaId, getReactionTarget, type ArchiveKind } from '@fluux/sdk/cache'
import { useToastStore } from '@/stores/toastStore'
import { useReactionMentionStore } from '@/stores/reactionMentionStore'
import { formatReactionNotification, reactionPreviewText } from '@/utils/reactionNotificationText'
import { useNavigateToTarget } from './useNavigateToTarget'
import { decideReactionNotification, type ReactionDecision } from './reactionNotificationDecision'

type ApplyBanner = (apply: () => void) => Promise<void>

async function getCachedReactionTarget(kind: ArchiveKind, thread: string, id: string, withdrawing: boolean) {
  // An existing banner may have been created from any reference the resident window resolved.
  // Keep the older cache lookup for new notices so recognizing more aliases only affects removal.
  return withdrawing ? getReactionTarget(kind, thread, id)
    : (await getMessage(kind, thread, id)) ?? await getMessageByStanzaId(kind, thread, id)
}

/**
 * Subscribes to reaction events and surfaces them as:
 * - A clickable toast (conversation not active) that navigates + scrolls to the message
 * - An in-flow mention chip (conversation active, message not last)
 * - Nothing (MAM replay, own reaction, not our message, or active + last message)
 *
 * Should be called once in GlobalEffects alongside other top-level effect hooks.
 */
export function useReactionNotifications(): void {
  const { client } = useXMPP()
  const { t } = useTranslation()
  const { navigateToConversation, navigateToRoom } = useNavigateToTarget()
  const presentation = useRef({ t, navigateToConversation, navigateToRoom })
  useEffect(() => {
    presentation.current = { t, navigateToConversation, navigateToRoom }
  }, [t, navigateToConversation, navigateToRoom])

  useEffect(() => {
    if (!client?.subscribe) return

    const pendingBanners = new Map<string, Promise<void>>()
    let subscribed = true
    const inBannerOrder = (thread: string, resolve: (applyBanner: ApplyBanner) => Promise<void>) => {
      const previous = pendingBanners.get(thread)
      // Later banner mutations wait for earlier lookups in the same thread:
      // two different references may resolve to the same message.
      const update = resolve(async (apply) => {
        if (previous) await previous
        if (subscribed) apply()
      }).catch((error: unknown) => {
        if (subscribed) console.warn('[Reactions] Could not resolve notification:', error)
      })
      const tail = Promise.all([previous, update]).then(() => {
        if (pendingBanners.get(thread) === tail) pendingBanners.delete(thread)
      })
      pendingBanners.set(thread, tail)
      return tail
    }

    const dispatchDecision = async (
      decision: ReactionDecision,
      m: {
        conversationId: string
        messageId: string
        reactorId: string
        reactorName: string
        emoji: string
        preview: string
        isRoom: boolean
      },
      applyBanner: ApplyBanner,
    ) => {
      if (!subscribed || decision.kind === 'none') return

      const label = formatReactionNotification(presentation.current.t, { name: m.reactorName, emoji: m.emoji, preview: m.preview })

      if (decision.kind === 'toast') {
        useToastStore.getState().addToast('info', label, 6000, () => {
          // Navigate by message reference: navigateToConversation/navigateToRoom set the
          // target's `targetMessageId` before activating, so the message list loads the
          // history slice around it (getMessagesAround) and scrolls — even when the reacted
          // message is far outside the loaded window. A DOM-query jump would silently no-op
          // there (#923).
          if (m.isRoom) {
            presentation.current.navigateToRoom(m.conversationId, m.messageId)
          } else {
            presentation.current.navigateToConversation(m.conversationId, m.messageId)
          }
        })
      } else {
        await applyBanner(() => {
          const activeId = m.isRoom ? roomStore.getState().activeRoomJid : chatStore.getState().activeConversationId
          if (activeId !== m.conversationId) return
          useReactionMentionStore.getState().addMention({
            id: `${m.conversationId}:${m.messageId}`,
            conversationId: m.conversationId,
            messageId: m.messageId,
            reactorId: m.reactorId,
            reactorName: m.reactorName,
            emoji: m.emoji,
            preview: m.preview,
          })
        })
      }
    }

    const unsubChat = client.subscribe('chat:reactions', ({ conversationId, messageId, reactorJid, emojis, isLive, unauthenticated }) => {
      // Only live reactions notify. Bail before any store/cache work so a MAM or
      // replayed reaction never triggers a durable-cache read we'd discard.
      if (!isLive) return

      // Skip own reactions
      const myJid = getBareJid(connectionStore.getState().jid ?? '')
      const reactorId = getBareJid(reactorJid)
      if (reactorId === myJid) return

      return inBannerOrder(`chat:${conversationId}`, async (applyBanner) => {
        const residentMessages = chatStore.getState().messages.get(conversationId) ?? []
        const message = findMessageById(residentMessages, messageId)
          ?? await getCachedReactionTarget('chat', conversationId, messageId, emojis.length === 0)
        if (!message || refusesUnauthenticatedSignal(message, { actorJid: reactorId, unauthenticated })) return

        const canonicalMessageId = message.id
        if (emojis.length === 0) {
          await applyBanner(() => useReactionMentionStore.getState().dismissMention(
            conversationId, `${conversationId}:${canonicalMessageId}`, reactorId,
          ))
          return
        }
        if (!message.isOutgoing) return

        const reactorName = getLocalPart(reactorJid)
        const decision = decideReactionNotification(
          { conversationId, messageId: canonicalMessageId, reactorName, emojis, isLive },
          {
            activeConversationId: chatStore.getState().activeConversationId,
            isLastMessage: residentMessages.at(-1)?.id === canonicalMessageId,
            isOwnOutgoing: true,
          },
        )

        await dispatchDecision(decision, {
          conversationId,
          messageId: canonicalMessageId,
          reactorId,
          reactorName,
          emoji: emojis[0] ?? '',
          preview: reactionPreviewText(message, presentation.current.t),
          isRoom: false,
        }, applyBanner)
      })
    })

    const unsubRoom = client.subscribe('room:reactions', ({ roomJid, messageId, reactorNick, emojis, isLive }) => {
      // Only live reactions notify — bail before any store/cache work.
      if (!isLive) return

      // Only act if we know the room
      const state = roomStore.getState()
      const room = state.rooms.get(roomJid)
      if (!room) return

      // Skip own reactions (by nick)
      if (reactorNick === room.nickname) return

      return inBannerOrder(`room:${roomJid}`, async (applyBanner) => {
        const roomMessages = state.messages.get(roomJid) ?? []
        const message = state.getMessage(roomJid, messageId)
          ?? await getCachedReactionTarget('room', roomJid, messageId, emojis.length === 0)
        if (!message) return

        const canonicalMessageId = message.id
        if (emojis.length === 0) {
          // An already visible banner can outlast a change to our room nickname.
          await applyBanner(() => useReactionMentionStore.getState().dismissMention(
            roomJid, `${roomJid}:${canonicalMessageId}`, reactorNick,
          ))
          return
        }
        if (!('nick' in message) || message.nick !== room.nickname) return

        const decision = decideReactionNotification(
          { conversationId: roomJid, messageId: canonicalMessageId, reactorName: reactorNick, emojis, isLive },
          {
            activeConversationId: state.activeRoomJid === roomJid ? roomJid : null,
            isLastMessage: roomMessages.at(-1)?.id === canonicalMessageId,
            isOwnOutgoing: true,
          },
        )

        await dispatchDecision(decision, {
          conversationId: roomJid,
          messageId: canonicalMessageId,
          reactorId: reactorNick,
          reactorName: reactorNick,
          emoji: emojis[0] ?? '',
          preview: reactionPreviewText(message, presentation.current.t),
          isRoom: true,
        }, applyBanner)
      })
    })

    return () => {
      subscribed = false
      unsubChat()
      unsubRoom()
    }
  }, [client])
}
