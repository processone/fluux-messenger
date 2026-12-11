import type { ComponentProps } from 'react'
import { platform } from '@/platform'
import { Tooltip } from '../Tooltip'

export function SidebarTooltip({ disabled, ...props }: ComponentProps<typeof Tooltip>) {
  return <Tooltip {...props} disabled={disabled || platform().shell === 'mobile'} />
}
