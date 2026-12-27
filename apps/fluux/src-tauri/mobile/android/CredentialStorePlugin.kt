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
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.security.KeyStore
import java.util.concurrent.Executors
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The one remembered sign-in, sealed with an AES-GCM key that the Android
 * Keystore generates and never exports.
 *
 * Plays the part of the iPhone keychain item (after first unlock, this device
 * only): the file sits in credential-encrypted storage, and in no_backup so
 * neither cloud backup nor device transfer copies it. A copy would be useless
 * anyway, since the key stays behind. A save replaces the whole record, so no
 * earlier account's password outlives it.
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
     * Null only when nothing is saved or this key can never open what is: the
     * web app then forgets the sign-in. Any other failure is thrown, so a
     * passing problem keeps it for a later launch.
     */
    @Synchronized
    fun read(context: Context): String? {
        val file = file(context)
        val sealed = try {
            file.readFully()
        } catch (missing: FileNotFoundException) {
            // Also thrown for a file that is there but unreadable, which is no absence.
            if (file.baseFile.exists()) throw missing
            return null
        }
        val key = existingKey() ?: return null
        if (sealed.size <= IV_BYTES) return null
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES))
        val plain = try { cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES) } catch (_: AEADBadTagException) { return null }
        return String(plain, Charsets.UTF_8)
    }

    @Synchronized
    fun write(context: Context, record: String) {
        val file = file(context)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        // Keystore keys refuse a caller-chosen IV; the cipher draws a fresh one.
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val sealed = cipher.iv + cipher.doFinal(record.toByteArray(Charsets.UTF_8))
        val stream = file.startWrite()
        try {
            stream.write(sealed)
            // Throws where finishWrite would only log a failed sync.
            stream.fd.sync()
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
        // finishWrite logs a failed commit (rename, or on older Android the
        // backup's removal) instead of throwing, and the next read then finds
        // the earlier record: read back what that read will find.
        file.finishWrite(stream)
        if (!file.readFully().contentEquals(sealed)) throw IOException("Saved sign-in was not replaced")
    }

    /**
     * Removes the record without opening it, so a lost or broken key cannot
     * block logout, then confirms nothing is left that a later read restores.
     */
    @Synchronized
    fun erase(context: Context) {
        val file = file(context)
        file.delete()
        // AtomicFile restores this backup name on a later read.
        val backup = File(file.baseFile.path + ".bak")
        if (file.baseFile.exists() || backup.exists()) throw IOException("Saved sign-in is still present")
    }
}

/** The secret store behind the Rust credential commands; the webview never calls it. */
@TauriPlugin
class CredentialStorePlugin(activity: Activity) : Plugin(activity) {
    private val context = activity.applicationContext

    // Commands from Rust arrive on the UI thread; Keystore calls and file writes leave it.
    private val worker = Executors.newSingleThreadExecutor()

    // The error names only the exception's class: a message could quote what it failed on.
    private fun answer(invoke: Invoke, failure: String, operation: () -> JSObject?) = worker.execute {
        val result = try {
            operation()
        } catch (error: Exception) {
            invoke.reject("$failure (${error.javaClass.simpleName})")
            return@execute
        }
        if (result == null) invoke.resolve() else invoke.resolve(result)
    }

    // The web app keeps its saved-sign-in flag for errors with this prefix
    // (keychain.ts), so a read that fails now is tried again at the next launch.
    @Command
    fun get(invoke: Invoke) = answer(invoke, "keychain-unavailable: Saved sign-in could not be read") {
        JSObject().put("record", CredentialStore.read(context))
    }

    @Command
    fun set(invoke: Invoke) = answer(invoke, "Saved sign-in could not be written") {
        CredentialStore.write(context, invoke.getArgs().getString("record"))
        null
    }

    @Command
    fun delete(invoke: Invoke) = answer(invoke, "Saved sign-in could not be erased") {
        CredentialStore.erase(context)
        null
    }
}
