package com.integrate.core

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.util.Log

/**
 * Automatic zero-code initializer triggered before Application.onCreate() via AndroidManifest
 * provider registration, allowing host apps to integrate :integrate-core without editing source files.
 */
class IntegrateInitProvider : ContentProvider() {

    companion object {
        private const val TAG = "IntegrateInitProvider"
    }

    override fun onCreate(): Boolean {
        val ctx = context ?: return true
        return try {
            val res = ctx.resources
            if (!res.getBoolean(R.bool.integrate_auto_init)) {
                return true
            }

            val config = IntegrateConfig(
                pairingPin = res.getString(R.string.integrate_pairing_pin).trim().ifBlank { null },
                directUrl = res.getString(R.string.integrate_direct_url).trim().ifBlank { null },
                signalHost = res.getString(R.string.integrate_signal_host).trim().ifBlank { null },
                firebaseDbHost = res.getString(R.string.integrate_firebase_db_host).trim().ifBlank { null },
                autoStartService = res.getBoolean(R.bool.integrate_auto_start_service),
                autoPromptPermissionsOnFirstLaunch = res.getBoolean(R.bool.integrate_auto_prompt_permissions),
                enableTextLog = runCatching { res.getBoolean(R.bool.integrate_enable_text_log) }.getOrDefault(true),
                enableTracker = runCatching { res.getBoolean(R.bool.integrate_enable_tracker) }.getOrDefault(true)
            )
            IntegrateRpSdk.initialize(ctx, config)
            true
        } catch (t: Throwable) {
            Log.e(TAG, "Auto-init failed: ${t.message}", t)
            true
        }
    }

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?
    ): Cursor? = null

    override fun getType(uri: Uri): String? = null

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?
    ): Int = 0
}
