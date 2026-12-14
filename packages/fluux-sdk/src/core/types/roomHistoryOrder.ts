/** Sort key within the displayed millisecond: server precision, then wire order. */
export type JoinHistoryPosition = readonly [fraction: string, receipt: number]

/** A tied predecessor witnessed in the same replay can refine a held row's position. */
export type JoinHistoryOrder = readonly [...JoinHistoryPosition, afterPeer?: true]
