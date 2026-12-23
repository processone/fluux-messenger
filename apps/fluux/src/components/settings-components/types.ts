import type { LucideIcon } from 'lucide-react'
import { User, Palette, Globe, Bell, Download, Ban, HardDrive, Lock, ShieldCheck, Gauge, Wrench, Bot, Info } from 'lucide-react'
import { AccessibilityIcon } from '@/components/ui/AccessibilityIcon'
import { platform } from '@/platform'
import { MCP_FEATURE_ENABLED } from '@/stores/mcpBridgeStore'

export type SettingsCategory =
  | 'profile'
  | 'appearance'
  | 'accessibility'
  | 'language'
  | 'notifications'
  | 'about'
  | 'privacy'
  | 'updates'
  | 'blocked'
  | 'performance'
  | 'storage'
  | 'encryption'
  | 'mcp'
  | 'advanced'

export type SettingsGroup = 'account' | 'general' | 'privacy' | 'system'

export interface SettingsCategoryConfig {
  id: SettingsCategory
  labelKey: string
  /** One-line summary shown under the title in the settings page header. */
  descriptionKey: string
  icon: LucideIcon
  group: SettingsGroup
  /** Only show in Tauri desktop app */
  desktopOnly?: boolean
  /** Only show when in-app updater is enabled (macOS/Windows, not Linux) */
  updaterOnly?: boolean
  /** Only show where media is cached on the filesystem, which the panel sizes and clears */
  mediaCacheOnly?: boolean
  /** Temporarily hidden regardless of platform (feature not ready to ship) */
  disabled?: boolean
}

export const SETTINGS_CATEGORIES: SettingsCategoryConfig[] = [
  { id: 'profile', labelKey: 'settings.categories.profile', descriptionKey: 'settings.categoryDescriptions.profile', icon: User, group: 'account' },

  { id: 'appearance', labelKey: 'settings.categories.appearance', descriptionKey: 'settings.categoryDescriptions.appearance', icon: Palette, group: 'general' },
  { id: 'accessibility', labelKey: 'settings.categories.accessibility', descriptionKey: 'settings.categoryDescriptions.accessibility', icon: AccessibilityIcon, group: 'general' },
  { id: 'language', labelKey: 'settings.categories.language', descriptionKey: 'settings.categoryDescriptions.language', icon: Globe, group: 'general' },
  { id: 'notifications', labelKey: 'settings.categories.notifications', descriptionKey: 'settings.categoryDescriptions.notifications', icon: Bell, group: 'general' },
  { id: 'about', labelKey: 'about.title', descriptionKey: 'settings.categoryDescriptions.about', icon: Info, group: 'general' },

  { id: 'encryption', labelKey: 'settings.categories.encryption', descriptionKey: 'settings.categoryDescriptions.encryption', icon: Lock, group: 'privacy' },
  { id: 'privacy', labelKey: 'settings.categories.privacy', descriptionKey: 'settings.categoryDescriptions.privacy', icon: ShieldCheck, group: 'privacy' },
  { id: 'blocked', labelKey: 'settings.categories.blocked', descriptionKey: 'settings.categoryDescriptions.blocked', icon: Ban, group: 'privacy' },

  { id: 'performance', labelKey: 'settings.categories.performance', descriptionKey: 'settings.categoryDescriptions.performance', icon: Gauge, group: 'system' },
  { id: 'storage', labelKey: 'settings.categories.storage', descriptionKey: 'settings.categoryDescriptions.storage', icon: HardDrive, mediaCacheOnly: true, group: 'system' },
  { id: 'updates', labelKey: 'settings.categories.updates', descriptionKey: 'settings.categoryDescriptions.updates', icon: Download, updaterOnly: true, group: 'system' },
  // MCP bridge is not usable yet: it needs an HTTPS URL that our client cannot
  // easily expose, so the config screen is hidden (and unreachable) for now.
  { id: 'mcp', labelKey: 'settings.categories.mcp', descriptionKey: 'settings.categoryDescriptions.mcp', icon: Bot, desktopOnly: true, group: 'system', disabled: !MCP_FEATURE_ENABLED },
  { id: 'advanced', labelKey: 'settings.categories.advanced', descriptionKey: 'settings.categoryDescriptions.advanced', icon: Wrench, group: 'system' },
]

/**
 * Get visible categories based on platform (web vs Tauri, Linux vs others)
 */
export function getVisibleCategories(): SettingsCategoryConfig[] {
  const updaterEnabled = platform().hasInAppUpdates
  return SETTINGS_CATEGORIES.filter(cat => {
    if (cat.disabled) return false
    if (cat.desktopOnly && platform().shell !== 'desktop') return false
    if (cat.updaterOnly && !updaterEnabled) return false
    if (cat.mediaCacheOnly && !platform().nativeMediaCache) return false
    return true
  })
}

/**
 * Default settings category to show when none specified
 */
export const DEFAULT_SETTINGS_CATEGORY: SettingsCategory = 'profile'

/**
 * Resolve a (possibly absent or platform-unavailable) requested category to
 * one that may actually render. The sidebar already hides platform-gated
 * entries, but the category also arrives via the URL, so a deep link on the
 * wrong platform (e.g. `mcp` or `storage` in the web build) must fall back to
 * the default instead of rendering a panel for a feature that cannot work.
 */
export function resolveSettingsCategory(requested: string | null | undefined): SettingsCategory {
  const category = (requested as SettingsCategory) || DEFAULT_SETTINGS_CATEGORY
  return getVisibleCategories().some((cat) => cat.id === category) ? category : DEFAULT_SETTINGS_CATEGORY
}

export interface SettingsGroupSection {
  group: SettingsGroup
  /** i18n key for the group header, or null for a group rendered with no header */
  labelKey: string | null
  items: SettingsCategoryConfig[]
}

const SETTINGS_GROUP_ORDER: SettingsGroup[] = ['account', 'general', 'privacy', 'system']

const SETTINGS_GROUP_LABEL_KEYS: Record<SettingsGroup, string | null> = {
  account: null,
  general: 'settings.groups.general',
  privacy: 'settings.groups.privacy',
  system: 'settings.groups.system',
}

/**
 * Group the platform-visible categories into ordered sections for the sidebar.
 * Groups with no visible items are omitted, so platform/updater filtering can
 * never leave an empty header behind.
 */
export function getGroupedVisibleCategories(): SettingsGroupSection[] {
  const visible = getVisibleCategories()
  return SETTINGS_GROUP_ORDER.map((group) => ({
    group,
    labelKey: SETTINGS_GROUP_LABEL_KEYS[group],
    items: visible.filter((cat) => cat.group === group),
  })).filter((section) => section.items.length > 0)
}
