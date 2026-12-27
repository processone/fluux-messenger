import { invoke } from '@tauri-apps/api/core'
import { createChannel, Importance, type Options } from '@tauri-apps/plugin-notification'
import { version } from '@tauri-apps/plugin-os'
import i18n from 'i18next'
import { platform } from '@/platform'
import type { MessageRowRef } from '@fluux/sdk'
import { osNotificationSilent } from './notificationSound'
import { reserveIOSNotification, isIOSNotificationCurrent } from '@/platform/ios/previewReadLedger'

const SILENT_CHANNEL_ID = 'fluux-silent'
// A drawable that apps/fluux/scripts/tauri-android-prepare.mjs installs. Without it the plugin
// shows Android's information icon. Naming it in plugins.notification.icon instead stops the app
// starting: the plugin's Rust side takes no configuration, so Tauri refuses any object there.
const ANDROID_STATUS_BAR_ICON = 'ic_stat_fluux'

/**
 * Post a notification through the Tauri notification plugin on mobile.
 * Desktop platforms use native Rust backends so notification clicks can be
 * routed back into the application.
 *
 * Calls the plugin command directly rather than going through the plugin's
 * `sendNotification()`: that wrapper is synchronous (`(options) => void`) and
 * builds `new window.Notification(...)`, whose injected shim starts the invoke
 * inside a floating async IIFE and drops the promise. A rejected command — ACL
 * denial, a payload that fails to deserialize into `NotificationData` — was
 * therefore swallowed with no trace on any platform. Awaiting it here puts the
 * failure on the console, which main.rs forwards into fluux.log so it shows up
 * in bug reports.
 *
 * The payload is what the shim would have sent: `{ options }` with `title`
 * already merged in by the caller.
 *
 * Scope note: this can only observe failures up to the command boundary. The
 * mobile plugin owns the later OS delivery lifecycle.
 *
 * Never rejects: callers post notifications fire-and-forget, and a failed
 * banner must not break message handling.
 */
export async function postPluginNotification(options: Options, selected?: MessageRowRef, superseded: () => boolean | Promise<boolean> = () => false): Promise<void> {
  try {
    if (platform().os === 'android') options = { ...options, icon: ANDROID_STATUS_BAR_ICON }
    // tauri-plugin-notification 2.8.1 always sends `inboxLines` as a list, empty when unset, and its
    // Android side then picks InboxStyle with no lines. Android shows the newest notification expanded,
    // so that view had the title and no text. A large body selects BigTextStyle, which the plugin
    // checks first, and keeps the text in both views. Leaving `inboxLines` unset would not be enough:
    // these alerts carry no actions, and with no style Android may give them no expanded layout. Drop
    // this only once the plugin itself shows the body both collapsed and expanded without a large body.
    if (platform().os === 'android' && options.body) {
      options = { ...options, largeBody: options.body }
    }
    if (platform().os === 'android' && osNotificationSilent() && !(Number.parseInt(version(), 10) < 8)) {
      await createChannel({
        id: SILENT_CHANNEL_ID,
        name: i18n.t('settings.notifications'),
        importance: Importance.Low,
        vibration: false,
      })
      options = { ...options, channelId: SILENT_CHANNEL_ID }
    }
    const extra = options.extra
    if (platform().os === 'ios' && extra?.navType === 'conversation' && typeof extra.navTarget === 'string' && typeof extra.messageId === 'string' && typeof extra.accountId === 'string') {
      const id = options.id ?? (crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff)
      if (!await reserveIOSNotification(extra.navTarget, extra.messageId, extra.accountId, String(id), selected)) return
      if (!isIOSNotificationCurrent(extra.navTarget, extra.messageId, extra.accountId, selected)) return
      options = { ...options, id }
    }
    if (await superseded()) return
    await invoke('plugin:notification|notify', { options })
  } catch (error) {
    console.error('[Notifications] Plugin notification failed:', error)
  }
}
