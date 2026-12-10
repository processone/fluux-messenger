import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { ForwardMessageModal } from '../ForwardMessageModal'
import type { FileAttachment, QuotedMessage } from '@fluux/sdk'

/** What a forward carries: the source message, its room link, and the file itself when it has one. */
export interface ForwardTarget {
  source: QuotedMessage
  link?: string
  attachment?: FileAttachment
}

const ForwardMessageContext = createContext<((target: ForwardTarget) => void) | null>(null)

/** Keep the picker alive when virtualized source rows leave the rendered range. */
export function ForwardMessageProvider({ conversationId, children }: { conversationId: string; children: ReactNode }) {
  const [target, setTarget] = useState<(ForwardTarget & { conversationId: string }) | null>(null)
  useEffect(() => { setTarget(null) }, [conversationId])
  const open = useCallback((next: ForwardTarget) => setTarget({ conversationId, ...next }), [conversationId])
  return (
    <ForwardMessageContext.Provider value={open}>
      {children}
      {target?.conversationId === conversationId && (
        <ForwardMessageModal key={`${conversationId}:${target.source.id}:${target.source.from}`} link={target.link} source={target.source} attachment={target.attachment} onClose={() => setTarget(null)} />
      )}
    </ForwardMessageContext.Provider>
  )
}

export function useForwardMessage() {
  return useContext(ForwardMessageContext)
}
