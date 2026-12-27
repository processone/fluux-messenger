package com.processone.fluux.push

import android.Manifest
import android.app.Activity
import android.app.Application
import android.app.Notification
import androidx.core.app.NotificationCompat
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.util.AtomicFile
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.security.MessageDigest
import java.util.UUID

/** Same-process entry point for an adapter after it authenticates and decodes a data-only delivery. */
object AndroidPush {
    private const val ROUTE = "com.processone.fluux.push.route"
    private const val TAG = "fluux-remote-direct"
    private const val ID = 1
    private const val GENERATION = "generation"
    private const val NONCE = "nonce"
    private const val MAX_EVENTS = 128
    private const val MAX_AGE_MS = 5 * 60 * 1000L
    private val marker = Regex("[a-zA-Z0-9_-]{1,128}")
    private var foreground: Activity? = null
    private var storageFailed = false

    @Synchronized
    internal fun resumed(activity: Activity) { foreground = activity }

    @Synchronized
    internal fun paused(activity: Activity) { if (foreground === activity) foreground = null }

    internal fun route(context: Context): String? = context.packageManager
        .getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
        .metaData?.getString(ROUTE)?.takeIf(marker::matches)

    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

    private fun allowed(context: Context) = manager(context).areNotificationsEnabled() &&
        (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)

    private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, "remote-push-v1.json"))

    private fun read(context: Context): JSONObject {
        if (storageFailed) return JSONObject()
        return try { JSONObject(String(file(context).readFully(), Charsets.UTF_8)) }
        catch (_: FileNotFoundException) { JSONObject() }
        catch (_: Exception) { JSONObject() }
    }

    private fun write(context: Context, state: JSONObject) {
        val file = file(context)
        try {
            val stream = file.startWrite()
            try {
                stream.write(state.toString().toByteArray(Charsets.UTF_8))
                file.finishWrite(stream)
            } catch (error: Exception) {
                file.failWrite(stream)
                throw error
            }
            storageFailed = false
        } catch (error: Exception) {
            storageFailed = true
            file.delete()
            manager(context).cancel(TAG, ID)
            throw error
        }
    }

    private fun owner(account: String): String = MessageDigest.getInstance("SHA-256")
        .digest(account.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    private fun channelId(sound: Boolean) = if (sound) "fluux-push-direct" else "fluux-push-direct-silent"

    private fun ensureChannel(context: Context, sound: Boolean) {
        if (Build.VERSION.SDK_INT < 26) return
        val notifications = manager(context)
        if (notifications.getNotificationChannel(channelId(sound)) != null) return
        notifications.createNotificationChannel(NotificationChannel(
            channelId(sound),
            text(context, if (sound) "fluux_push_channel" else "fluux_push_channel_silent"),
            if (sound) NotificationManager.IMPORTANCE_DEFAULT else NotificationManager.IMPORTANCE_LOW,
        ).apply {
            setShowBadge(false)
            if (!sound) { setSound(null, null); enableVibration(false) }
        })
    }

    private fun text(context: Context, name: String): String =
        context.getString(context.resources.getIdentifier(name, "string", context.packageName))

    private fun matching(state: JSONObject, route: String, generation: String): Boolean =
        state.optBoolean("optedIn") && state.optString("route") == route &&
            state.optString(GENERATION) == generation && marker.matches(generation)

    private fun clearAlert(context: Context, state: JSONObject) {
        state.remove("alert")
        state.remove("pending")
        write(context, state)
        manager(context).cancel(TAG, ID)
    }

    /** Invoked by the foreground bridge, never by the sender. Only redacted state leaves this store. */
    @Synchronized
    internal fun command(context: Context, args: JSONObject): JSONObject {
        val operation = args.getString("operation")
        val route = route(context) ?: run {
            if ((operation == "prepare" || operation == "revoke") && read(context).length() != 0) {
                clearAlert(context, JSONObject())
            }
            return JSONObject().put("available", false)
        }
        var state = read(context)
        val account = args.optString("account").takeIf { it.isNotEmpty() }?.let(::owner)
        val matches = account != null && state.optString("owner") == account && state.optString("route") == route
        val retired = JSONObject()
        if (matches && (operation in listOf("revoke", "disarm") || (operation == "preference" && !args.getBoolean("optedIn")))) {
            if (state.has(GENERATION)) retired.put(GENERATION, state.getString(GENERATION))
            if (state.has("registration")) retired.put("registration", state.getJSONObject("registration"))
        }
        when (operation) {
            "prepare" -> if (!matches && account != null) {
                state = JSONObject().put("owner", account).put("route", route).put("lease", UUID.randomUUID().toString())
                clearAlert(context, state)
            }
            "revoke" -> {
                check(matches || account == null || !state.has(GENERATION))
                state = JSONObject()
                clearAlert(context, state)
            }
            "disarm" -> if (matches) {
                state.put("lease", UUID.randomUUID().toString())
                state.remove(GENERATION)
                state.remove("registration")
                clearAlert(context, state)
            }
            "preference" -> if (matches) {
                if (state.optBoolean("optedIn") != args.getBoolean("optedIn")) {
                    state.put("optedIn", args.getBoolean("optedIn"))
                    state.put("lease", UUID.randomUUID().toString())
                    state.remove(GENERATION)
                    state.remove("registration")
                    clearAlert(context, state)
                }
            }
            "policy" -> if (matches) {
                if (args.has("sound")) state.put("sound", args.getBoolean("sound"))
                if (args.has("quiet")) state.put("quiet", args.getBoolean("quiet"))
                write(context, state)
            }
            "activate" -> if (matches && state.optBoolean("optedIn") && allowed(context) &&
                state.optString("lease") == args.getString("lease")) {
                val generation = args.getString(GENERATION)
                require(marker.matches(generation))
                if (state.optString(GENERATION) != generation) {
                    val registration = args.getJSONObject("registration")
                    state.put("registration", JSONObject().put("jid", registration.getString("jid")).put("node", registration.getString("node")))
                    state.put(GENERATION, generation)
                    clearAlert(context, state)
                }
            }
            "consume" -> {
                val pending = state.optJSONObject("pending")
                if (!matches || pending == null) return JSONObject().put("consumed", false)
                state.remove("pending")
                write(context, state)
                return JSONObject().put("consumed", allowed(context) && matching(state, route, pending.optString(GENERATION)) &&
                    pending.optLong("tapUntil") > System.currentTimeMillis())
            }
            "status" -> if (matches && args.has("fenceActivation") &&
                state.optString("lease") == args.getString("fenceActivation")) {
                // A status read resolving a lost reply must also fence a late activate.
                state.put("lease", UUID.randomUUID().toString())
                write(context, state)
            }
            else -> error("Unknown Android push operation")
        }
        val current = account != null && state.optString("owner") == account && state.optString("route") == route
        return retired.put("available", true).put("route", route).put("permission", allowed(context))
            .put("optedIn", current && state.optBoolean("optedIn"))
            .put("registered", current && state.has(GENERATION))
            .apply {
                if (current && operation == "status") {
                    put("lease", state.optString("lease"))
                    if (state.has(GENERATION)) put(GENERATION, state.getString(GENERATION))
                    if (state.has("registration")) put("registration", state.getJSONObject("registration"))
                }
                if (current && operation == "activate") put("activated", state.optString(GENERATION) == args.optString(GENERATION))
            }
    }

    @Synchronized
    fun deliver(context: Context, provider: String, generation: String, eventId: String, expiresAt: Long, directMessage: Boolean): Boolean {
        val now = System.currentTimeMillis()
        if (!directMessage || provider != route(context) || !marker.matches(eventId) ||
            expiresAt <= now || expiresAt > now + MAX_AGE_MS) return false
        val state = read(context)
        if (!matching(state, provider, generation) || !allowed(context)) return false
        val events = state.optJSONObject("events") ?: JSONObject()
        val expired = events.keys().asSequence().filter { events.getLong(it) <= now }.toList()
        expired.forEach { events.remove(it) }
        // Retain every unexpired receipt. At capacity, dropping new events is safer than accepting a replay.
        if (events.has(eventId) || events.length() >= MAX_EVENTS) return false
        events.put(eventId, expiresAt)
        state.put("events", events)
        if (foreground != null || state.optBoolean("quiet")) { write(context, state); return false }

        val sound = state.optBoolean("sound")
        ensureChannel(context, sound)
        if (Build.VERSION.SDK_INT >= 26 && manager(context).getNotificationChannel(channelId(sound))?.importance == NotificationManager.IMPORTANCE_NONE) {
            write(context, state)
            return false
        }
        val nonce = UUID.randomUUID().toString()
        state.put("alert", JSONObject().put(GENERATION, generation).put(NONCE, nonce).put("expires", expiresAt))
        write(context, state)
        val tap = Intent(context, AndroidPushTapActivity::class.java).putExtra(NONCE, nonce)
        val pending = PendingIntent.getActivity(context, ID, tap, PendingIntent.FLAG_CANCEL_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return try {
            // Android refuses to post with icon 0, so a build without the drawable keeps the previous icon.
            val builder = NotificationCompat.Builder(context, channelId(sound))
                .setSmallIcon(context.resources.getIdentifier("ic_stat_fluux", "drawable", context.packageName)
                    .takeIf { it != 0 } ?: android.R.drawable.ic_dialog_email)
                .setContentTitle(text(context, "fluux_push_title"))
                .setContentText(text(context, "fluux_push_body"))
                .setContentIntent(pending).setAutoCancel(true).setOnlyAlertOnce(true)
                .setShowWhen(false).setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setTimeoutAfter(expiresAt - now)
            if (!sound) builder.setSilent(true)
            else if (Build.VERSION.SDK_INT < 26) builder.setDefaults(Notification.DEFAULT_SOUND)
            manager(context).notify(TAG, ID, builder.build())
            true
        } catch (_: SecurityException) { false }
    }

    private fun validAlert(state: JSONObject, route: String, alert: JSONObject): Boolean =
        matching(state, route, alert.optString(GENERATION)) &&
            (Build.VERSION.SDK_INT < 26 || alert.optLong("expires") > System.currentTimeMillis())

    @Synchronized
    internal fun recordTap(context: Context, nonce: String?): Boolean {
        val route = route(context) ?: return false
        val state = read(context)
        val alert = state.optJSONObject("alert") ?: return false
        if (nonce == null || alert.optString(NONCE) != nonce || !allowed(context) || !validAlert(state, route, alert)) return false
        state.remove("alert")
        state.put("pending", alert.put("tapUntil", System.currentTimeMillis() + MAX_AGE_MS))
        write(context, state)
        return true
    }
}

class AndroidPushApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        if (AndroidPush.route(this) == null) return
        val launcherClass = packageManager.getLaunchIntentForPackage(packageName)?.component?.className ?: return
        // The first resume can precede Tauri's plugin registration on a cold launch.
        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) {
                if (activity.javaClass.name == launcherClass) AndroidPush.resumed(activity)
            }
            override fun onActivityPaused(activity: Activity) = AndroidPush.paused(activity)
            override fun onActivityDestroyed(activity: Activity) = AndroidPush.paused(activity)
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
            override fun onActivityStarted(activity: Activity) = Unit
            override fun onActivityStopped(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
        })
    }
}

class AndroidPushTapActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            if (AndroidPush.recordTap(this, intent.getStringExtra("nonce"))) {
                packageManager.getLaunchIntentForPackage(packageName)?.let { main ->
                    startActivity(main.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
                }
            }
        } catch (_: Exception) {
            // A failed private state write must not launch from an unverified tap.
        } finally { finish() }
    }
}
