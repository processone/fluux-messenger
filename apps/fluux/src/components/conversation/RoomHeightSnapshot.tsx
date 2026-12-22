import { Component, createContext, type ReactNode } from 'react'

type Capture = (outgoingJid: string) => void
type Register = (capture: Capture) => () => void
export const RoomHeightSnapshotContext = createContext<Register | null>(null)

type Props = { jid: string; children: ReactNode }

/** Keep this above the keyed room subtree so the outgoing list is still mounted. */
export class RoomHeightSnapshot extends Component<Props> {
  private capture?: Capture

  private register: Register = capture => {
    this.capture = capture
    return () => {
      if (this.capture === capture) this.capture = undefined
    }
  }

  getSnapshotBeforeUpdate(previous: Props) {
    // By layout cleanup, sibling mutations can already have invalidated layout.
    if (previous.jid !== this.props.jid) this.capture?.(previous.jid)
    return null
  }

  componentDidUpdate() {
    // React requires this lifecycle alongside getSnapshotBeforeUpdate.
  }

  render() {
    return (
      <RoomHeightSnapshotContext.Provider value={this.register}>
        {this.props.children}
      </RoomHeightSnapshotContext.Provider>
    )
  }
}
