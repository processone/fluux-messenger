package com.processone.fluux.push

import android.app.Activity
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@TauriPlugin
class AndroidPushPlugin(activity: Activity) : Plugin(activity) {
    private val context = activity.applicationContext

    override fun onResume(activity: AppCompatActivity) = AndroidPush.resumed(activity)
    override fun onPause(activity: AppCompatActivity) = AndroidPush.paused(activity)
    override fun onDestroy(activity: AppCompatActivity) = AndroidPush.paused(activity)

    @Command
    fun update(invoke: Invoke) {
        try {
            invoke.resolve(JSObject(AndroidPush.command(context, invoke.getArgs()).toString()))
        } catch (_: Exception) {
            invoke.reject("Android push state unavailable")
        }
    }
}
