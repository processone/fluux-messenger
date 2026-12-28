package com.processone.fluux.statusbar

import android.app.Activity
import android.os.Handler
import android.os.Looper
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.lang.ref.WeakReference

/**
 * Matches the status bar's clock and icons to the theme the page shows.
 *
 * The generated activity picks the status bar appearance once, from the system theme,
 * when it is created. It handles uiMode changes itself, so a later switch to or from
 * system dark mode does not recreate it, and Fluux's own Light or Dark choice can
 * differ from the system anyway.
 */
@TauriPlugin
class StatusBarAppearancePlugin(activity: Activity) : Plugin(activity) {
    private val main = Handler(Looper.getMainLooper())
    // Both are read and written only on the main thread.
    private var current = WeakReference(activity)
    // Until the page reports its theme, the activity keeps the appearance it chose at launch.
    private var lightTheme: Boolean? = null

    @Command
    fun setAppearance(invoke: Invoke) {
        val light = when (invoke.getArgs().getString("theme")) {
            "light" -> true
            "dark" -> false
            else -> return invoke.reject("theme must be light or dark")
        }
        main.post {
            lightTheme = light
            current.get()?.let(::applyAppearance)
            invoke.resolve()
        }
    }

    // Tauri loads a plugin once per process; a recreated activity starts from the system's appearance again.
    override fun onResume(activity: AppCompatActivity) {
        current = WeakReference(activity)
        applyAppearance(activity)
    }

    private fun applyAppearance(activity: Activity) {
        val light = lightTheme ?: return
        // A light status bar appearance draws dark icons, for a light background.
        WindowCompat.getInsetsController(activity.window, activity.window.decorView)
            .isAppearanceLightStatusBars = light
    }
}
