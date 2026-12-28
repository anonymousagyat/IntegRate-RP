package com.integrate.app.data.repository

import android.content.Context
import com.integrate.app.domain.model.InstalledAppInfo
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

class DetectedAppsStore(context: Context) {

    private val appContext = context.applicationContext
    private val prefs by lazy {
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    private val _detectedApps = MutableStateFlow<List<InstalledAppInfo>>(emptyList())
    val detectedApps: StateFlow<List<InstalledAppInfo>> = _detectedApps.asStateFlow()

    @Volatile
    private var loaded = false

    fun getSnapshot(): List<InstalledAppInfo> {
        ensureLoaded()
        return _detectedApps.value
    }

    @Synchronized
    fun recordDetectedApp(packageName: String, displayName: String) {
        if (packageName.isBlank()) return
        ensureLoaded()
        val existing = prefs.getString(packageName, null)
        if (existing == displayName) return
        prefs.edit().putString(packageName, displayName).apply()
        _detectedApps.value = readSnapshotLocked()
    }

    @Synchronized
    private fun ensureLoaded() {
        if (loaded) return
        _detectedApps.value = readSnapshotLocked()
        loaded = true
    }

    private fun readSnapshotLocked(): List<InstalledAppInfo> {
        return runCatching {
            prefs.all.entries.mapNotNull { (pkg, value) ->
                val label = (value as? String)?.takeIf { it.isNotBlank() } ?: pkg
                InstalledAppInfo(
                    packageName = pkg,
                    displayName = label,
                    profileSerial = -1L,
                    isCloneProfile = false
                )
            }
        }.getOrDefault(emptyList())
    }

    companion object {
        private const val PREFS_NAME = "detected_foreground_apps"
    }
}
