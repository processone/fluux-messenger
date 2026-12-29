package com.processone.fluux.omemo

import android.app.Activity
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
import java.security.KeyStore
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@TauriPlugin
class OmemoKeysPlugin(activity: Activity) : Plugin(activity) {
    private val context = activity.applicationContext

    private companion object {
        val worker = Executors.newSingleThreadExecutor()
        const val PROVIDER = "AndroidKeyStore"
        const val ALIAS = "fluux-omemo-wrap-v1"
        const val CIPHER = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        val SLOT = Regex("e2ee-store-v1:[0-9A-F]{64}")
    }

    private fun answer(invoke: Invoke, operation: () -> JSObject?) = worker.execute {
        try {
            val result = operation()
            if (result == null) invoke.resolve() else invoke.resolve(result)
        } catch (error: Exception) {
            invoke.reject("OMEMO key storage failed (${error.javaClass.simpleName})")
        }
    }

    private fun slot(invoke: Invoke): String = invoke.getArgs().getString("account").also {
        require(SLOT.matches(it))
    }

    private fun file(account: String): AtomicFile = AtomicFile(
        File(File(context.noBackupFilesDir, "omemo-wrapped-keys-v1"), account.substringAfter(':'))
    )

    private fun keyStore(): KeyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }

    private fun existingKey(): SecretKey? = keyStore().getKey(ALIAS, null) as SecretKey?

    private fun read(file: AtomicFile): ByteArray? = try {
        file.readFully()
    } catch (error: FileNotFoundException) {
        if (file.baseFile.exists() || File(file.baseFile.path + ".bak").exists()) throw error
        null
    }

    private fun wrappingKey(): SecretKey = existingKey() ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).run {
        // A missing installation key cannot be replaced while any wrapped account key remains.
        val directory = File(context.noBackupFilesDir, "omemo-wrapped-keys-v1")
        check(!directory.exists() || directory.list()?.isEmpty() == true)
        init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build())
        generateKey()
    }

    @Command
    fun profile(invoke: Invoke) = answer(invoke) {
        JSObject().put("path", context.noBackupFilesDir.absolutePath)
    }

    @Command
    fun get(invoke: Invoke) = answer(invoke) {
        val account = slot(invoke)
        val bytes = read(file(account))
        if (bytes == null) JSObject() else {
            val cipher = Cipher.getInstance(CIPHER)
            cipher.init(Cipher.DECRYPT_MODE, checkNotNull(existingKey()), GCMParameterSpec(128, bytes, 0, IV_BYTES))
            cipher.updateAAD(account.toByteArray(Charsets.UTF_8))
            val key = cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES)
            JSObject().put("key", String(key, Charsets.UTF_8))
        }
    }

    @Command
    fun put(invoke: Invoke) = answer(invoke) {
        val account = slot(invoke)
        val file = file(account)
        check(read(file) == null)
        val cipher = Cipher.getInstance(CIPHER)
        cipher.init(Cipher.ENCRYPT_MODE, wrappingKey())
        cipher.updateAAD(account.toByteArray(Charsets.UTF_8))
        val sealed = cipher.iv + cipher.doFinal(invoke.getArgs().getString("key").toByteArray(Charsets.UTF_8))
        val out = file.startWrite()
        try {
            out.write(sealed)
            out.fd.sync()
        } catch (error: Exception) {
            file.failWrite(out)
            throw error
        }
        file.finishWrite(out)
        // Android's commit API can log an error instead of returning it.
        check(file.readFully().contentEquals(sealed))
        null
    }

    @Command
    fun delete(invoke: Invoke) = answer(invoke) {
        val file = file(slot(invoke))
        file.delete()
        check(!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists() && !File(file.baseFile.path + ".new").exists())
        null
    }
}
