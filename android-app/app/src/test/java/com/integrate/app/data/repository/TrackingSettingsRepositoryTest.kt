package com.integrate.app.data.repository

import android.app.Application
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class TrackingSettingsRepositoryTest {

    @Test
    fun updatesAndClampsSettings_persistingAcrossInstances() {
        val context = ApplicationProvider.getApplicationContext<Application>()
        val repo1 = TrackingSettingsRepository(context)
        assertEquals(30_000L, repo1.config.value.minSessionDurationMs)
        assertEquals(2_500L, repo1.config.value.captureIntervalMs)

        repo1.updateMinSessionDurationMs(45_000L)
        repo1.updateCaptureIntervalMs(3_000L)

        val repo2 = TrackingSettingsRepository(context)
        assertEquals(45_000L, repo2.config.value.minSessionDurationMs)
        assertEquals(3_000L, repo2.config.value.captureIntervalMs)

        repo2.updateMinSessionDurationMs(1_000L)
        repo2.updateCaptureIntervalMs(500L)
        assertEquals(5_000L, repo2.config.value.minSessionDurationMs)
        assertEquals(1_500L, repo2.config.value.captureIntervalMs)
    }
}
