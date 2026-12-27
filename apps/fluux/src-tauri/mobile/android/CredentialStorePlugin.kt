package com.processone.fluux.credentials

import android.app.Activity
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import java.util.concurrent.Executors
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The remembered sign-in, sealed with an AES-GCM key that the Android Keystore
 * generates and never exports.
 *
 * Plays the part of the iPhone keychain item (after first unlock, this device
 * only): the file sits in credential-encrypted storage, and in no_backup so
 * neither cloud backup nor device transfer copies it. A copy would be useless
 * anyway, since the key stays behind.
 */
internal object CredentialStore {
    private const val KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "fluux-credentials-v1"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128

    private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, "credentials-v1.bin"))

    private fun keyStore(): KeyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

    private fun existingKey(): SecretKey? = keyStore().getKey(KEY_ALIAS, null) as SecretKey?

    private fun key(): SecretKey = existingKey() ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
        init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        generateKey()
    }

    /**
     * Data this key cannot open, or no key at all, reads as an empty store: the
     * next write replaces it. Any other failure is thrown, so a write never
     * replaces entries it could not read.
     */
    private fun read(context: Context): JSONObject {
        val sealed = try { file(context).readFully() } catch (_: FileNotFoundException) { return JSONObject() }
        val key = existingKey() ?: return JSONObject()
        if (sealed.size <= IV_BYTES) return JSONObject()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES))
        val plain = try { cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES) } catch (_: AEADBadTagException) { return JSONObject() }
        return JSONObject(String(plain, Charsets.UTF_8))
    }

    private fun write(context: Context, entries: JSONObject) {
        val file = file(context)
        if (entries.length() == 0) {
            file.delete()
            return
        }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        // Keystore keys refuse a caller-chosen IV; the cipher draws a fresh one.
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val sealed = cipher.iv + cipher.doFinal(entries.toString().toByteArray(Charsets.UTF_8))
        val stream = file.startWrite()
        try {
            stream.write(sealed)
            file.finishWrite(stream)
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
    }

    @Synchronized
    fun get(context: Context, account: String): String? =
        read(context).let { if (it.has(account)) it.getString(account) else null }

    @Synchronized
    fun set(context: Context, account: String, secret: String) {
        write(context, read(context).put(account, secret))
    }

    @Synchronized
    fun delete(context: Context, account: String) {
        val entries = read(context)
        if (entries.remove(account) != null) write(context, entries)
    }
}

/** The secret store behind the Rust credential commands; the webview never calls it. */
@TauriPlugin
class CredentialStorePlugin(activity: Activity) : Plugin(activity) {
    private val context = activity.applicationContext

    // Commands from Rust arrive on the UI thread; Keystore calls and file writes leave it.
    private val worker = Executors.newSingleThreadExecutor()

    // The error never carries the exception's message: a JSON parse error quotes the
    // decrypted text it failed on, which would put the password in logcat.
    private fun answer(invoke: Invoke, operation: () -> JSObject?) = worker.execute {
        val result = try {
            operation()
        } catch (error: Exception) {
            invoke.reject("Credential store unavailable (${error.javaClass.simpleName})")
            return@execute
        }
        if (result == null) invoke.resolve() else invoke.resolve(result)
    }

    @Command
    fun get(invoke: Invoke) = answer(invoke) {
        JSObject().put("secret", CredentialStore.get(context, invoke.getArgs().getString("account")))
    }

    @Command
    fun set(invoke: Invoke) = answer(invoke) {
        val args = invoke.getArgs()
        CredentialStore.set(context, args.getString("account"), args.getString("secret"))
        null
    }

    @Command
    fun delete(invoke: Invoke) = answer(invoke) {
        CredentialStore.delete(context, invoke.getArgs().getString("account"))
        null
    }
}
