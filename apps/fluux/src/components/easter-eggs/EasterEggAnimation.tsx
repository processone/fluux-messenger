import type { ComponentType } from 'react'
import { ChristmasAnimation } from './ChristmasAnimation'
import { FireworksAnimation } from './FireworksAnimation'
import { BirthdayAnimation } from './BirthdayAnimation'

type OverlayProps = { onComplete: () => void; senderName?: string }

function NewYearFireworksAnimation(props: OverlayProps) {
  return <FireworksAnimation {...props} palette="newyear" />
}

/**
 * Wire animation name → overlay component. Adding a new easter egg means one
 * entry here plus a command in `commands/registry.ts` — the views stay
 * untouched.
 */
const ANIMATIONS: Record<string, ComponentType<OverlayProps>> = {
  christmas: ChristmasAnimation,
  fireworks: FireworksAnimation,
  'newyear-fireworks': NewYearFireworksAnimation,
  birthday: BirthdayAnimation,
}

interface EasterEggAnimationProps {
  animation: string
  onComplete: () => void
  senderName?: string
}

/** Full-screen easter-egg overlay dispatcher. Unknown names (e.g. eggs from newer clients) render nothing. */
export function EasterEggAnimation({ animation, onComplete, senderName }: EasterEggAnimationProps) {
  // `animation` is wire-controlled (any contact/occupant can send it): only accept the map's own
  // properties, so prototype-chain keys like '__proto__'/'constructor'/'toString' never resolve.
  const Overlay = Object.hasOwn(ANIMATIONS, animation) ? ANIMATIONS[animation] : undefined
  if (!Overlay) return null
  return <Overlay onComplete={onComplete} senderName={senderName} />
}
