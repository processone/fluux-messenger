export function isDockedMembersToggle(toggle: HTMLElement | null | undefined): toggle is HTMLElement {
  // Read the same CSS breakpoint as the dock without depending on a resize render.
  return !!toggle && getComputedStyle(toggle).getPropertyValue('--room-members-dock') === '1'
}
