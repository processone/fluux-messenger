import { occupantsCoverRoom } from '@/hooks/usePaneMode'

export function isDockedMembersToggle(toggle: HTMLElement | null | undefined): toggle is HTMLElement {
  // Compact landscape can still cover the room past the CSS dock breakpoint.
  return !!toggle && getComputedStyle(toggle).getPropertyValue('--room-members-dock') === '1' && !occupantsCoverRoom()
}
