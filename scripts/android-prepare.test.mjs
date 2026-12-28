import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { prepareAndroid } from '../apps/fluux/scripts/tauri-android-prepare.mjs'

const androidAttribute = (element, name) => element.getAttributeNS('http://schemas.android.com/apk/res/android', name)
const parseXml = text => new JSDOM(text, { contentType: 'application/xml' }).window.document

function generatedMainActivity(main) {
  const path = join(main, 'java/net/processone/fluux/MainActivity.kt')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `package net.processone.fluux

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
`)
  return path
}

test('Android preparation emits network and activity configuration and installs native overlays without enabling any push provider, idempotently', () => {
  const project = mkdtempSync(join(tmpdir(), 'fluux-android-'))
  try {
    const main = join(project, 'app/src/main')
    mkdirSync(main, { recursive: true })
    const manifest = join(main, 'AndroidManifest.xml')
    const activitySource = generatedMainActivity(main)
    const generatedFlags = 'orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode'
    writeFileSync(manifest, `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application android:label="Fluux" android:usesCleartextTraffic="true">
      <activity android:name=".MainActivity" android:configChanges="${generatedFlags}" />
    </application>
    </manifest>`)
    prepareAndroid(project)
    const first = readFileSync(manifest, 'utf8')
    const firstActivity = readFileSync(activitySource, 'utf8')
    assert.equal(firstActivity, `package net.processone.fluux

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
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


  override fun onCreate(savedInstanceState: Bundle?) {
    discardRestoredNotification(savedInstanceState)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
`)
    const document = parseXml(first)
    const application = document.querySelector('manifest > application')
    assert.ok(application)
    // Cold-start foreground suppression must be installed before Tauri creates the WebView.
    assert.equal(androidAttribute(application, 'name'), 'com.processone.fluux.push.AndroidPushApplication')
    assert.equal(androidAttribute(application, 'networkSecurityConfig'), '@xml/fluux_network_security_config')
    assert.equal(androidAttribute(application, 'label'), 'Fluux')
    assert.equal(androidAttribute(application, 'usesCleartextTraffic'), 'false')
    assert.deepEqual(Array.from(document.querySelectorAll('manifest > uses-permission'), element => androidAttribute(element, 'name')).sort(), [
      'android.permission.ACCESS_NETWORK_STATE',
      'android.permission.INTERNET',
      'android.permission.POST_NOTIFICATIONS',
    ])
    const activities = Array.from(application.querySelectorAll('activity'))
    assert.equal(activities.length, 3)
    assert.deepEqual(Object.fromEntries(activities.map(activity => [androidAttribute(activity, 'name'), androidAttribute(activity, 'windowSoftInputMode')])), {
      '.MainActivity': 'adjustResize',
      'com.processone.fluux.push.AndroidPushTapActivity': null,
      'com.processone.shareinbox.ReceiveShareActivity': null,
    })
    assert.deepEqual(Object.fromEntries(activities.map(activity => [androidAttribute(activity, 'name'), androidAttribute(activity, 'configChanges')])), {
      '.MainActivity': `${generatedFlags}|fontScale|assetsPaths`,
      'com.processone.fluux.push.AndroidPushTapActivity': null,
      'com.processone.shareinbox.ReceiveShareActivity': null,
    })
    const tap = activities.find(activity => androidAttribute(activity, 'name') === 'com.processone.fluux.push.AndroidPushTapActivity')
    assert.equal(androidAttribute(tap, 'exported'), 'false')
    assert.equal(tap.querySelector('intent-filter'), null)
    assert.equal(application.querySelector('meta-data'), null)
    const receiver = activities.find(activity => androidAttribute(activity, 'name') === 'com.processone.shareinbox.ReceiveShareActivity')
    assert.ok(receiver)
    assert.equal(androidAttribute(receiver, 'exported'), 'true')
    assert.equal(androidAttribute(receiver, 'excludeFromRecents'), 'true')
    assert.deepEqual(Array.from(receiver.querySelectorAll('intent-filter'), filter => ({
      actions: Array.from(filter.querySelectorAll('action'), element => androidAttribute(element, 'name')),
      categories: Array.from(filter.querySelectorAll('category'), element => androidAttribute(element, 'name')),
      mimeTypes: Array.from(filter.querySelectorAll('data'), element => androidAttribute(element, 'mimeType')),
    })), [{ actions: ['android.intent.action.SEND'], categories: ['android.intent.category.DEFAULT'], mimeTypes: ['*/*'] }])
    const policyPath = join(main, 'res/xml/fluux_network_security_config.xml')
    const policy = parseXml(readFileSync(policyPath, 'utf8'))
    assert.equal(policy.documentElement.localName, 'network-security-config')
    assert.deepEqual(Array.from(policy.querySelectorAll('base-config'), element => element.getAttribute('cleartextTrafficPermitted')), ['false'])
    assert.deepEqual(Array.from(policy.querySelectorAll('domain-config'), config => ({
      cleartextTrafficPermitted: config.getAttribute('cleartextTrafficPermitted'),
      domains: Array.from(config.querySelectorAll('domain'), domain => ({
        name: domain.textContent.trim(),
        includeSubdomains: domain.getAttribute('includeSubdomains'),
      })).sort((a, b) => a.name.localeCompare(b.name)),
    })), [{
      cleartextTrafficPermitted: 'true',
      domains: ['127.0.0.1', 'localhost', '::1'].sort((a, b) => a.localeCompare(b)).map(name => ({ name, includeSubdomains: 'false' })),
    }])
    const overlays = [
      ['KeyboardInsetsPlugin.kt', 'java/com/processone/fluux/keyboard/KeyboardInsetsPlugin.kt'],
      // android_credentials.rs registers this class by package and name at startup.
      ['CredentialStorePlugin.kt', 'java/com/processone/fluux/credentials/CredentialStorePlugin.kt'],
      ['StatusBarAppearancePlugin.kt', 'java/com/processone/fluux/statusbar/StatusBarAppearancePlugin.kt'],
      ['AndroidPush.kt', 'java/com/processone/fluux/push/AndroidPush.kt'],
      ['AndroidPushPlugin.kt', 'java/com/processone/fluux/push/AndroidPushPlugin.kt'],
      ['push-strings.xml', 'res/values/fluux_push_strings.xml'],
      ['ic_stat_fluux.xml', 'res/drawable/ic_stat_fluux.xml'],
      ['notification-keep.xml', 'res/raw/fluux_notification_keep.xml'],
    ]
    const checkOverlays = () => {
      for (const [source, target] of overlays) {
        assert.deepEqual(readFileSync(join(main, target)),
          readFileSync(new URL(`../apps/fluux/src-tauri/mobile/android/${source}`, import.meta.url)), target)
      }
    }
    checkOverlays()
    prepareAndroid(project)
    assert.equal(readFileSync(manifest, 'utf8'), first)
    assert.equal(readFileSync(activitySource, 'utf8'), firstActivity)
    assert.ok(parseXml(readFileSync(policyPath, 'utf8')).documentElement.isEqualNode(policy.documentElement))
    checkOverlays()
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('Android preparation installs the notification icon as a vector drawable with a resource keep directive', () => {
  const project = mkdtempSync(join(tmpdir(), 'fluux-android-'))
  try {
    const main = join(project, 'app/src/main')
    generatedMainActivity(main)
    writeFileSync(join(main, 'AndroidManifest.xml'), `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application><activity android:name=".MainActivity" /></application>
    </manifest>`)
    prepareAndroid(project)
    const icon = parseXml(readFileSync(join(main, 'res/drawable/ic_stat_fluux.xml'), 'utf8'))
    assert.equal(icon.documentElement.localName, 'vector')
    assert.ok(icon.querySelectorAll('path').length > 0)
    const keep = parseXml(readFileSync(join(main, 'res/raw/fluux_notification_keep.xml'), 'utf8')).documentElement
    assert.equal(keep.getAttributeNS('http://schemas.android.com/tools', 'keep'), '@drawable/ic_stat_fluux')
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('Android preparation replaces the template launcher icons with the Fluux icons', () => {
  const project = mkdtempSync(join(tmpdir(), 'fluux-android-'))
  try {
    const main = join(project, 'app/src/main')
    generatedMainActivity(main)
    mkdirSync(join(main, 'res/mipmap-mdpi'), { recursive: true })
    writeFileSync(join(main, 'res/mipmap-mdpi/ic_launcher.png'), 'template icon')
    writeFileSync(join(main, 'AndroidManifest.xml'), `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application><activity android:name=".MainActivity" /></application>
    </manifest>`)
    prepareAndroid(project)
    const icons = fileURLToPath(new URL('../apps/fluux/src-tauri/icons/android/', import.meta.url))
    const files = readdirSync(icons, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => relative(icons, join(entry.parentPath, entry.name)))
    assert.ok(files.includes(join('mipmap-mdpi', 'ic_launcher.png')))
    assert.ok(files.includes(join('mipmap-anydpi-v26', 'ic_launcher.xml')))
    for (const file of files) {
      assert.deepEqual(readFileSync(join(main, 'res', file)), readFileSync(join(icons, file)), file)
    }
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('Android preparation updates the text zoom block written by an earlier preparation in place', () => {
  const project = mkdtempSync(join(tmpdir(), 'fluux-android-'))
  try {
    const main = join(project, 'app/src/main')
    const source = generatedMainActivity(main)
    writeFileSync(join(main, 'AndroidManifest.xml'), `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application><activity android:name=".MainActivity" /></application>
    </manifest>`)
    writeFileSync(source, readFileSync(source, 'utf8').replace('{\n', `{
  // Begin Fluux text zoom
  private var currentWebView: android.webkit.WebView? = null

  override fun onWebViewCreate(webView: android.webkit.WebView) {
    super.onWebViewCreate(webView)
    currentWebView = webView
  }

  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    // Keeping the existing WebView skips the font-scale read it does at creation.
    currentWebView?.settings?.textZoom = Math.round(newConfig.fontScale * 100)
  }
  // End Fluux text zoom

`))
    prepareAndroid(project)
    const updated = readFileSync(source, 'utf8')
    assert.equal(updated.match(/private var currentWebView/g).length, 1)
    assert.equal(updated.match(/override fun onWebViewCreate/g).length, 1)
    assert.equal(updated.match(/Begin Fluux text zoom/g).length, 1)
    assert.match(updated, /onBackPressedDispatcher\.addCallback\(this, backCallback\)/)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})
