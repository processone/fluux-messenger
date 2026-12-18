package com.processone.fluux.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONObject

/** Debug overlay for a disposable emulator only. Not part of Android preparation. */
class PushFixture : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val account = intent.getStringExtra("account") ?: "alix@chat.example.test"
        val generation = intent.getStringExtra("generation") ?: "first-registration"
        val action = intent.getStringExtra("step") ?: error("Missing fixture step")
        fun command(operation: String, extra: JSONObject.() -> Unit = {}): JSONObject = AndroidPush.command(
            context, JSONObject().put("operation", operation).put("account", account).apply(extra),
        )
        resultData = when (action) {
            "prepare" -> command("prepare").toString()
            "opt-in" -> command("preference") { put("optedIn", true) }.toString()
            "opt-out" -> command("preference") { put("optedIn", false) }.toString()
            "arm" -> {
                val lease = command("status").getString("lease")
                command("activate") {
                    put("lease", lease)
                    put("generation", generation)
                    put("registration", JSONObject().put("jid", "push.chat.example.test").put("node", "devices/handset"))
                }.getBoolean("activated").toString()
            }
            "status" -> command("status").let { "available=${it.optBoolean("available")} permission=${it.optBoolean("permission")} registered=${it.optBoolean("registered")}" }
            "sound" -> command("policy") { put("sound", intent.getBooleanExtra("sound", false)) }.toString()
            "quiet" -> command("policy") { put("quiet", intent.getBooleanExtra("quiet", false)) }.toString()
            "deliver" -> AndroidPush.deliver(
                context,
                intent.getStringExtra("provider") ?: "fixture",
                generation,
                intent.getStringExtra("event") ?: error("Missing event ID"),
                System.currentTimeMillis() + intent.getLongExtra("ttl", 60000L),
                intent.getBooleanExtra("direct", true),
            ).toString()
            "consume" -> command("consume").optBoolean("consumed").toString()
            "logout" -> { command("revoke"); "revoked" }
            else -> error("Unknown fixture step")
        }
    }
}
