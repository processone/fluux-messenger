import { shareResources } from './mobile-share-resources.mjs'
import { copyFileSync, cpSync, globSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const mobileSource = name => fileURLToPath(new URL(`../src-tauri/mobile/android/${name}`, import.meta.url))
// `tauri android init` ships Tauri's own launcher icons; the Fluux set must overwrite them.
const launcherIcons = fileURLToPath(new URL('../src-tauri/icons/android', import.meta.url))

function prepareMainActivity(main) {
  const sources = globSync('java/**/MainActivity.kt', { cwd: main })
  if (sources.length !== 1) throw new Error('Expected one generated Android MainActivity source')
  const source = join(main, sources[0])
  const activity = readFileSync(source, 'utf8')
  const declaration = /^class MainActivity : TauriActivity\(\) \{\r?$/m
  if (!declaration.test(activity)) throw new Error('Unexpected generated Android MainActivity declaration')
  const onCreate = /^(  override fun onCreate\(savedInstanceState: Bundle\?\) \{\r?\n)(?:    discardRestoredNotification\(savedInstanceState\)\r?\n)?/m
  if (!onCreate.test(activity)) throw new Error('Unexpected generated Android MainActivity onCreate hook')
  // Keep the managed block recognizable in projects initialized by earlier Fluux versions.
  const managed = /\n  \/\/ Begin Fluux text zoom\r?\n[\s\S]*?\n  \/\/ End Fluux text zoom\r?\n/
  const callbacks = `
  // Begin Fluux text zoom
  private var currentWebView: android.webkit.WebView? = null

  private fun discardRestoredNotification(savedInstanceState: Bundle?) {
    // Android can rebuild a task using the tap that originally opened it.
    if (savedInstanceState == null) return
    val launch = intent ?: return
    val notificationId = app.tauri.notification.NOTIFICATION_INTENT_KEY
    if (!launch.hasExtra(notificationId)) return
    setIntent(android.content.Intent(launch).apply {
      removeExtra(notificationId)
      removeExtra(app.tauri.notification.NOTIFICATION_OBJ_INTENT_KEY)
    })
  }

  override fun onNewIntent(intent: android.content.Intent) {
    // A stopped singleTask activity can receive a new intent before Tauri loads its plugins.
    setIntent(intent)
    super.onNewIntent(intent)
  }

  // Tauri's AppPlugin keeps its Back callback and WebView on the first activity, so after a
  // recreation Back must be handled by this activity's own WebView. The callback is enabled
  // only while the WebView can go back, so Back at the root stays with Android's predictive preview.
  private val backCallback = object : androidx.activity.OnBackPressedCallback(false) {
    override fun handleOnBackPressed() {
      val webView = currentWebView
      if (webView != null && webView.canGoBack()) {
        webView.goBack()
      } else {
        isEnabled = false
        @Suppress("DEPRECATION")
        this@MainActivity.onBackPressed()
      }
    }
  }

  override fun onWebViewCreate(webView: android.webkit.WebView) {
    super.onWebViewCreate(webView)
    currentWebView = webView
    onBackPressedDispatcher.addCallback(this, backCallback)
    updateBackCallback(webView)
  }

  override fun onWebViewHistoryChanged(webView: android.webkit.WebView) {
    super.onWebViewHistoryChanged(webView)
    updateBackCallback(webView)
  }

  // The WebView still reports its previous history while the history callback runs, so read it
  // after the current message.
  private fun updateBackCallback(webView: android.webkit.WebView) {
    webView.post { backCallback.isEnabled = webView.canGoBack() }
  }

  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    // Keeping the existing WebView skips the font-scale read it does at creation.
    currentWebView?.settings?.textZoom = Math.round(newConfig.fontScale * 100)
  }
  // End Fluux text zoom
`
  const prepared = activity.replace(onCreate, '$1    discardRestoredNotification(savedInstanceState)\n')
  writeFileSync(source, managed.test(prepared)
    ? prepared.replace(managed, callbacks)
    : prepared.replace(declaration, `$&${callbacks}\n`))
}

export function prepareAndroid(project) {
  const main = join(project, 'app/src/main')
  shareResources(main)
  cpSync(launcherIcons, join(main, 'res'), { recursive: true })
  const manifestPath = join(main, 'AndroidManifest.xml')
  let manifest = readFileSync(manifestPath, 'utf8')
  if (!/<application\b/.test(manifest)) throw new Error('Android manifest has no application')
  manifest = manifest.replace(/<application\b[^>]*>/, tag => {
    const applicationClass = 'com.processone.fluux.push.AndroidPushApplication'
    const declaredClass = tag.match(/\s+android:name="([^"]*)"/)?.[1]
    if (declaredClass && declaredClass !== applicationClass) throw new Error('Android manifest already has a custom application class')
    const clean = tag.replace(/\s+android:(?:name|networkSecurityConfig|usesCleartextTraffic)="[^"]*"/g, '')
    return clean.replace('<application', `<application android:name="${applicationClass}" android:networkSecurityConfig="@xml/fluux_network_security_config" android:usesCleartextTraffic="false"`)
  })
  // Hickory reads the active network's DNS servers through ConnectivityManager.
  for (const permission of ['INTERNET', 'ACCESS_NETWORK_STATE', 'POST_NOTIFICATIONS']) {
    if (!manifest.includes(`android.permission.${permission}`)) {
      manifest = manifest.replace('</manifest>', `    <uses-permission android:name="android.permission.${permission}" />\n</manifest>`)
    }
  }
  if (!manifest.includes('com.processone.shareinbox.ReceiveShareActivity')) {
    manifest = manifest.replace('</application>', `
      <activity android:name="com.processone.shareinbox.ReceiveShareActivity" android:exported="true" android:excludeFromRecents="true">
        <intent-filter>
          <action android:name="android.intent.action.SEND" />
          <category android:name="android.intent.category.DEFAULT" />
          <data android:mimeType="*/*" />
        </intent-filter>
      </activity>
    </application>`)
  }
  if (!manifest.includes('com.processone.fluux.push.AndroidPushTapActivity')) {
    manifest = manifest.replace('</application>', `
      <activity android:name="com.processone.fluux.push.AndroidPushTapActivity" android:exported="false"
        android:excludeFromRecents="true" android:theme="@android:style/Theme.NoDisplay" />
    </application>`)
  }
  // Before API 30 Android reports the keyboard as a window inset only under adjustResize.
  // KeyboardInsetsPlugin turns that inset into a WebView resize.
  if (!/<activity\b[^>]*android:name="\.MainActivity"/.test(manifest)) throw new Error('Android manifest has no main activity')
  manifest = manifest.replace(/<activity\b[^>]*android:name="\.MainActivity"[^>]*>/, tag => {
    const configChanges = /\s+android:configChanges="([^"]*)"/
    const flags = new Set((tag.match(configChanges)?.[1] ?? '').split('|').filter(Boolean))
    flags.add('fontScale')
    flags.add('assetsPaths')
    const clean = tag.replace(/\s+android:windowSoftInputMode="[^"]*"/g, '').replace(configChanges, '')
    return clean.replace('<activity', `<activity android:windowSoftInputMode="adjustResize" android:configChanges="${[...flags].join('|')}"`)
  })
  prepareMainActivity(main)
  const pluginPath = join(main, 'java/com/processone/fluux/keyboard/KeyboardInsetsPlugin.kt')
  mkdirSync(dirname(pluginPath), { recursive: true })
  copyFileSync(mobileSource('KeyboardInsetsPlugin.kt'), pluginPath)
  const credentialsPath = join(main, 'java/com/processone/fluux/credentials/CredentialStorePlugin.kt')
  mkdirSync(dirname(credentialsPath), { recursive: true })
  copyFileSync(mobileSource('CredentialStorePlugin.kt'), credentialsPath)
  const omemoPath = join(main, 'java/com/processone/fluux/omemo/OmemoKeysPlugin.kt')
  mkdirSync(dirname(omemoPath), { recursive: true })
  copyFileSync(mobileSource('OmemoKeysPlugin.kt'), omemoPath)
  const statusBarPath = join(main, 'java/com/processone/fluux/statusbar/StatusBarAppearancePlugin.kt')
  mkdirSync(dirname(statusBarPath), { recursive: true })
  copyFileSync(mobileSource('StatusBarAppearancePlugin.kt'), statusBarPath)
  const pushSources = join(main, 'java/com/processone/fluux/push')
  mkdirSync(pushSources, { recursive: true })
  for (const source of ['AndroidPush.kt', 'AndroidPushPlugin.kt']) {
    copyFileSync(mobileSource(source), join(pushSources, source))
  }
  const values = join(main, 'res/values')
  mkdirSync(values, { recursive: true })
  copyFileSync(mobileSource('push-strings.xml'), join(values, 'fluux_push_strings.xml'))
  // Without this drawable the notification plugin falls back to Android's information icon.
  const drawables = join(main, 'res/drawable')
  mkdirSync(drawables, { recursive: true })
  copyFileSync(mobileSource('ic_stat_fluux.xml'), join(drawables, 'ic_stat_fluux.xml'))
  const raw = join(main, 'res/raw')
  mkdirSync(raw, { recursive: true })
  copyFileSync(mobileSource('notification-keep.xml'), join(raw, 'fluux_notification_keep.xml'))
  const policyPath = join(main, 'res/xml/fluux_network_security_config.xml')
  mkdirSync(dirname(policyPath), { recursive: true })
  writeFileSync(policyPath, `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="false" />
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">::1</domain>
  </domain-config>
</network-security-config>
`)
  writeFileSync(manifestPath, manifest)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  prepareAndroid(fileURLToPath(new URL('../src-tauri/gen/android', import.meta.url)))
}
