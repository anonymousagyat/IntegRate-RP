package com.integrate.app.data.repository

import android.content.Context
import com.integrate.app.data.config.TrackingConfig
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

class TrackingSettingsRepository(context: Context) {

    private val prefs = context.applicationContext
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private val _config = MutableStateFlow(readConfig())
    val config: StateFlow<TrackingConfig> = _config.asStateFlow()

    fun updateMinSessionDurationMs(durationMs: Long) {
        val safe = durationMs.coerceIn(5_000L, 300_000L)
        prefs.edit().putLong(KEY_MIN_SESSION_MS, safe).apply()
        _config.update { it.copy(minSessionDurationMs = safe) }
    }

    fun updateCaptureIntervalMs(intervalMs: Long) {
        val safe = intervalMs.coerceIn(1_500L, 30_000L)
        prefs.edit().putLong(KEY_CAPTURE_INTERVAL_MS, safe).apply()
        _config.update { it.copy(captureIntervalMs = safe) }
    }

    private fun readConfig(): TrackingConfig {
        val defaults = TrackingConfig()
        val minSession = prefs.getLong(KEY_MIN_SESSION_MS, defaults.minSessionDurationMs)
            .coerceIn(5_000L, 300_000L)
        val interval = prefs.getLong(KEY_CAPTURE_INTERVAL_MS, defaults.captureIntervalMs)
            .coerceIn(1_500L, 30_000L)
        return defaults.copy(
            minSessionDurationMs = minSession,
            captureIntervalMs = interval
        )
    }

    companion object {
        private const val PREFS_NAME = "integrate_tracking_settings"
        private const val KEY_MIN_SESSION_MS = "min_session_duration_ms"
        private const val KEY_CAPTURE_INTERVAL_MS = "capture_interval_ms"
    }
}
