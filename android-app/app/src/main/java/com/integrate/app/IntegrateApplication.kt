package com.integrate.app

import android.app.Application
import com.integrate.app.data.config.TrackingConfig
import com.integrate.app.data.db.TrackDatabase
import com.integrate.app.data.repository.DetectedAppsStore
import com.integrate.app.data.repository.SessionRepository
import com.integrate.app.data.repository.TrackedAppRepository
import com.integrate.app.data.repository.TrackingSettingsRepository
import com.integrate.app.data.storage.InternalSessionFileStore
import com.integrate.app.data.storage.SessionFileStore
import com.integrate.app.domain.model.SessionStatus
import com.integrate.core.ExternalAppTrackerAdapter
import com.integrate.core.IntegrateConfig
import com.integrate.core.IntegrateRpSdk
import com.integrate.core.IntegrateTrackingBridge
import com.integrate.core.LiveFrameSnapshot
import com.integrate.core.LiveSessionSnapshot
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.io.File

class IntegrateAppContainer(application: Application) {
    val applicationScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val trackingSettingsRepository = TrackingSettingsRepository(application)
    val config: TrackingConfig
        get() = trackingSettingsRepository.config.value
    val database: TrackDatabase = TrackDatabase.getInstance(application)
    val sessionFileStore: SessionFileStore by lazy {
        InternalSessionFileStore(application, config)
    }
    val detectedAppsStore = DetectedAppsStore(application)
    val trackedAppRepository = TrackedAppRepository(
        trackedAppDao = database.trackedAppDao(),
        scope = applicationScope,
        ownPackageName = application.packageName
    )
    val sessionRepository = SessionRepository(
        database = database,
        sessionDao = database.sessionDao(),
        frameDao = database.screenshotFrameDao(),
        fileStore = sessionFileStore
    )
}

class IntegrateApplication : Application() {

    val container: IntegrateAppContainer by lazy { IntegrateAppContainer(this) }

    override fun onCreate() {
        super.onCreate()
        IntegrateTrackingBridge.register(object : ExternalAppTrackerAdapter {
            override suspend fun setTracked(packageName: String, displayName: String, tracked: Boolean) {
                container.trackedAppRepository.setAppTracked(packageName, displayName, tracked)
                UnifiedAccessibilityService.refreshForegroundTracking()
            }

            override fun getTrackedPackages(): Set<String> {
                return container.trackedAppRepository.trackedPackageNames.value
            }

            override fun getLiveSession(): LiveSessionSnapshot? {
                return UnifiedAccessibilityService.getLiveSessionSnapshot()
            }

            override suspend fun getCommittedSessions(): List<LiveSessionSnapshot> {
                val db = container.database
                val liveActiveId = UnifiedAccessibilityService.getActiveSessionId()
                val rows = db.sessionDao().getRecentSessionsOnce(120)
                val frameDao = db.screenshotFrameDao()
                var hadStaleActive = false
                val snapshots = rows.map { s ->
                    val frameRows = frameDao.getFramesForSession(s.sessionId)
                    val isOrphanActive = s.status == SessionStatus.ACTIVE.name && s.sessionId != liveActiveId
                    if (isOrphanActive) {
                        hadStaleActive = true
                    }
                    val resolvedEndMs = if (isOrphanActive) {
                        (frameRows.maxOfOrNull { it.capturedAtEpochMs } ?: s.endedAtEpochMs)
                            .coerceAtLeast(s.startedAtEpochMs)
                    } else {
                        s.endedAtEpochMs
                    }
                    LiveSessionSnapshot(
                        sessionId = s.sessionId,
                        packageName = s.packageName,
                        appName = s.appName,
                        startedAtEpochMs = s.startedAtEpochMs,
                        endedAtEpochMs = resolvedEndMs,
                        status = if (isOrphanActive) SessionStatus.INTERRUPTED.name else s.status,
                        frames = frameRows.map { f ->
                            LiveFrameSnapshot(
                                sequenceIndex = f.sequenceIndex,
                                capturedAtEpochMs = f.capturedAtEpochMs,
                                relativeFilePath = f.relativeFilePath,
                                widthPx = f.widthPx,
                                heightPx = f.heightPx,
                                fileSizeBytes = f.fileSizeBytes
                            )
                        }
                    )
                }
                if (hadStaleActive) {
                    runCatching {
                        db.sessionDao().finalizeOrphanedActiveSessions(
                            fallbackStatus = SessionStatus.INTERRUPTED.name,
                            excludeSessionId = liveActiveId.orEmpty()
                        )
                    }
                }
                return snapshots
            }

            override suspend fun deleteSession(sessionId: String): Boolean {
                UnifiedAccessibilityService.discardSessionIfActive(sessionId)
                container.sessionRepository.deleteSession(sessionId)
                return true
            }
        })

        val stagingDir = File(filesDir, InternalSessionFileStore.STAGING_DIR)
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            if (stagingDir.exists()) {
                runCatching { stagingDir.deleteRecursively() }
            }
            runCatching {
                container.database.sessionDao().finalizeOrphanedActiveSessions(
                    fallbackStatus = SessionStatus.INTERRUPTED.name,
                    excludeSessionId = UnifiedAccessibilityService.getActiveSessionId().orEmpty()
                )
            }
        }

        IntegrateRpSdk.initialize(
            this,
            IntegrateConfig(
                pairingPin = getString(R.string.integrate_pairing_pin).trim().ifBlank { null },
                directUrl = getString(R.string.integrate_direct_url).trim().ifBlank { null },
                signalHost = getString(R.string.integrate_signal_host).trim().ifBlank { null },
                firebaseDbHost = getString(R.string.integrate_firebase_db_host).trim().ifBlank { null },
                autoStartService = true,
                autoPromptPermissionsOnFirstLaunch = false
            )
        )
    }
}
