package com.processone.fluux.push

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@TauriPlugin
class AndroidPushPlugin(activity: Activity) : Plugin(activity) {
    private val context = activity.applicationContext

    @Command
    fun update(invoke: Invoke) {
        try {
            invoke.resolve(JSObject(AndroidPush.command(context, invoke.getArgs()).toString()))
        } catch (_: Exception) {
            invoke.reject("Android push state unavailable")
        }
    }
}
