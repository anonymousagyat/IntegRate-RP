package com.integrate.app.service

import android.graphics.Bitmap
import com.integrate.app.data.config.TrackingConfig
import com.integrate.app.data.repository.ProvisionalFrameRecord
import com.integrate.app.data.repository.SessionRepository
import com.integrate.app.data.storage.SessionFileStore
import com.integrate.app.domain.model.SessionStatus
import com.integrate.core.LiveFrameSnapshot
import com.integrate.core.LiveSessionSnapshot
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.util.UUID

class SessionLifecycleCoordinator(
    private val scope: CoroutineScope,
    private val ioDispatcher: CoroutineDispatcher,
    private val configProvider: () -> TrackingConfig,
    private val timeProvider: TimeProvider,
    private val fileStore: SessionFileStore,
    private val sessionRepository: SessionRepository,
    private val trackedPackagesProvider: suspend () -> Set<String>,
    private val appNameResolver: (String) -> String,
    private val captureRequester: (sessionId: String) -> Unit,
    private val ownPackageName: String,
    private val statusListener: (String?) -> Unit = {},
    private val idGenerator: () -> String = { UUID.randomUUID().toString() }
) {

    constructor(
        scope: CoroutineScope,
        ioDispatcher: CoroutineDispatcher,
        config: TrackingConfig,
        timeProvider: TimeProvider,
        fileStore: SessionFileStore,
        sessionRepository: SessionRepository,
        trackedPackagesProvider: suspend () -> Set<String>,
        appNameResolver: (String) -> String,
        captureRequester: (sessionId: String) -> Unit,
        ownPackageName: String,
        statusListener: (String?) -> Unit = {},
        idGenerator: () -> String = { UUID.randomUUID().toString() }
    ) : this(
        scope = scope,
        ioDispatcher = ioDispatcher,
        configProvider = { config },
        timeProvider = timeProvider,
        fileStore = fileStore,
        sessionRepository = sessionRepository,
        trackedPackagesProvider = trackedPackagesProvider,
        appNameResolver = appNameResolver,
        captureRequester = captureRequester,
        ownPackageName = ownPackageName,
        statusListener = statusListener,
        idGenerator = idGenerator
    )

    private val config: TrackingConfig
        get() = configProvider()

    private data class ActiveSession(
        val sessionId: String,
        val packageName: String,
        val appName: String,
        val startedAtEpochMs: Long,
        val startedElapsedMs: Long,
        var isCommitted: Boolean = false,
        var isPausedForOverlay: Boolean = false,
        var nextSequenceIndex: Int = 0,
        var committedFrameCount: Int = 0,
        var committedCoverPath: String? = null,
        val stagedFrames: MutableList<ProvisionalFrameRecord> = mutableListOf(),
        var captureJob: Job? = null,
        var promotionJob: Job? = null,
        var overlayTimeoutJob: Job? = null
    )

    private val mutex = Mutex()
    private var activeSession: ActiveSession? = null
    @Volatile
    private var cachedLiveSnapshot: LiveSessionSnapshot? = null

    fun currentSessionId(): String? = activeSession?.sessionId

    fun isCommittedSessionActive(): Boolean = activeSession?.isCommitted == true

    fun getLiveSessionSnapshot(): LiveSessionSnapshot? = cachedLiveSnapshot

    suspend fun discardSessionIfActive(sessionId: String) {
        mutex.withLock {
            val current = activeSession ?: return
            if (current.sessionId != sessionId) return
            current.captureJob?.cancel()
            current.promotionJob?.cancel()
            current.overlayTimeoutJob?.cancel()
            current.stagedFrames.clear()
            activeSession = null
            cachedLiveSnapshot = null
            withContext(ioDispatcher) {
                fileStore.discardStaging(sessionId)
            }
        }
    }

    private fun refreshLiveSnapshotLocked() {
        val current = activeSession
        cachedLiveSnapshot = if (current == null || current.isCommitted || current.stagedFrames.isEmpty()) {
            null
        } else {
            val lastMs = current.stagedFrames.maxOfOrNull { it.capturedAtEpochMs } ?: current.startedAtEpochMs
            LiveSessionSnapshot(
                sessionId = current.sessionId,
                packageName = current.packageName,
                appName = current.appName,
                startedAtEpochMs = current.startedAtEpochMs,
                endedAtEpochMs = lastMs,
                frames = current.stagedFrames.map {
                    LiveFrameSnapshot(
                        sequenceIndex = it.sequenceIndex,
                        capturedAtEpochMs = it.capturedAtEpochMs,
                        relativeFilePath = it.stagedRelativePath,
                        widthPx = it.widthPx,
                        heightPx = it.heightPx,
                        fileSizeBytes = it.fileSizeBytes
                    )
                }
            )
        }
    }

    suspend fun onForegroundAppChanged(packageName: String) {
        mutex.withLock {
            val current = activeSession
            if (current != null && current.packageName == packageName) {
                current.overlayTimeoutJob?.cancel()
                current.overlayTimeoutJob = null
                if (current.isPausedForOverlay) {
                    current.isPausedForOverlay = false
                    startCaptureLoopLocked(current, immediateFirstCapture = true)
                }
                return
            }

            if (current != null) {
                closeCurrentSessionLocked(current, SessionStatus.COMPLETED)
            }

            val trackedPackages = trackedPackagesProvider()
            if (packageName != ownPackageName && packageName in trackedPackages) {
                startProvisionalSessionLocked(packageName)
            }
        }
    }

    suspend fun onTransientSystemOverlay() {
        mutex.withLock {
            val current = activeSession ?: return
            if (current.isPausedForOverlay) {
                return
            }
            current.isPausedForOverlay = true
            current.captureJob?.cancel()
            current.captureJob = null

            val targetSessionId = current.sessionId
            current.overlayTimeoutJob?.cancel()
            current.overlayTimeoutJob = scope.launch {
                delay(config.systemOverlayGracePeriodMs)
                mutex.withLock {
                    val latest = activeSession
                    if (latest != null && latest.sessionId == targetSessionId && latest.isPausedForOverlay) {
                        closeCurrentSessionLocked(latest, SessionStatus.COMPLETED)
                    }
                }
            }
        }
    }

    suspend fun onScreenOff() {
        mutex.withLock {
            val current = activeSession ?: return
            closeCurrentSessionLocked(current, SessionStatus.COMPLETED)
        }
    }

    suspend fun onServiceDestroyed() {
        mutex.withLock {
            val current = activeSession ?: return
            closeCurrentSessionLocked(current, SessionStatus.INTERRUPTED)
        }
    }

    suspend fun onBitmapCaptured(
        sessionId: String,
        bitmap: Bitmap,
        capturedAtEpochMs: Long = timeProvider.nowMs()
    ) {
        try {
            mutex.withLock {
                val current = activeSession
                if (current == null || current.sessionId != sessionId || current.isPausedForOverlay) {
                    return
                }

                val sequenceIndex = current.nextSequenceIndex
                current.nextSequenceIndex += 1
                val relativeOffsetMs = (capturedAtEpochMs - current.startedAtEpochMs).coerceAtLeast(0L)

                val stored = withContext(ioDispatcher) {
                    fileStore.saveFrame(
                        sessionId = current.sessionId,
                        isCommitted = current.isCommitted,
                        sequenceIndex = sequenceIndex,
                        bitmap = bitmap
                    )
                }

                if (!current.isCommitted) {
                    current.stagedFrames += ProvisionalFrameRecord(
                        sequenceIndex = sequenceIndex,
                        capturedAtEpochMs = capturedAtEpochMs,
                        relativeOffsetMs = relativeOffsetMs,
                        stagedRelativePath = stored.relativePath,
                        widthPx = stored.widthPx,
                        heightPx = stored.heightPx,
                        fileSizeBytes = stored.fileSizeBytes
                    )
                    refreshLiveSnapshotLocked()
                    val elapsedMs = (timeProvider.elapsedRealtimeMs() - current.startedElapsedMs)
                        .coerceAtLeast(0L)
                    statusListener(
                        "Staging ${current.appName}: ${elapsedMs / 1000}s / ${
                            config.minSessionDurationMs / 1000
                        }s (${current.stagedFrames.size} shots)"
                    )
                    if (elapsedMs >= config.minSessionDurationMs && current.stagedFrames.isNotEmpty()) {
                        promoteActiveSessionLocked(current, capturedAtEpochMs)
                    }
                } else {
                    sessionRepository.appendCommittedFrame(
                        sessionId = current.sessionId,
                        sequenceIndex = sequenceIndex,
                        capturedAtEpochMs = capturedAtEpochMs,
                        relativeOffsetMs = relativeOffsetMs,
                        relativeFilePath = stored.relativePath,
                        widthPx = stored.widthPx,
                        heightPx = stored.heightPx,
                        fileSizeBytes = stored.fileSizeBytes
                    )
                    current.committedFrameCount += 1
                    if (current.committedCoverPath == null) {
                        current.committedCoverPath = stored.relativePath
                    }
                    statusListener(
                        "Recording ${current.appName}: ${current.committedFrameCount} shots"
                    )
                }
            }
        } finally {
            if (!bitmap.isRecycled) {
                bitmap.recycle()
            }
        }
    }

    private fun startProvisionalSessionLocked(packageName: String) {
        val nowEpoch = timeProvider.nowMs()
        val nowElapsed = timeProvider.elapsedRealtimeMs()
        val session = ActiveSession(
            sessionId = idGenerator(),
            packageName = packageName,
            appName = appNameResolver(packageName),
            startedAtEpochMs = nowEpoch,
            startedElapsedMs = nowElapsed
        )
        activeSession = session

        val targetSessionId = session.sessionId
        session.promotionJob = scope.launch {
            delay(config.minSessionDurationMs)
            mutex.withLock {
                val latest = activeSession
                if (
                    latest != null &&
                    latest.sessionId == targetSessionId &&
                    !latest.isCommitted &&
                    latest.stagedFrames.isNotEmpty()
                ) {
                    promoteActiveSessionLocked(latest, timeProvider.nowMs())
                }
            }
        }

        startCaptureLoopLocked(session, immediateFirstCapture = false)
    }

    private fun startCaptureLoopLocked(
        session: ActiveSession,
        immediateFirstCapture: Boolean
    ) {
        session.captureJob?.cancel()
        val targetSessionId = session.sessionId
        session.captureJob = scope.launch {
            if (!immediateFirstCapture) {
                delay(config.initialCaptureDelayMs)
            }
            while (isActive) {
                val shouldRequest = mutex.withLock {
                    val latest = activeSession
                    latest != null && latest.sessionId == targetSessionId && !latest.isPausedForOverlay
                }
                if (!shouldRequest) break
                captureRequester(targetSessionId)
                delay(config.captureIntervalMs)
            }
        }
    }

    private suspend fun promoteActiveSessionLocked(
        session: ActiveSession,
        nowEpochMs: Long
    ) {
        if (session.isCommitted || session.stagedFrames.isEmpty()) return
        val committedPaths = sessionRepository.commitProvisionalSession(
            sessionId = session.sessionId,
            packageName = session.packageName,
            appName = session.appName,
            startedAtEpochMs = session.startedAtEpochMs,
            lastUpdatedAtEpochMs = nowEpochMs,
            provisionalFrames = session.stagedFrames.toList()
        )
        session.isCommitted = true
        session.committedFrameCount = committedPaths.size
        session.committedCoverPath = committedPaths.firstOrNull()
        session.stagedFrames.clear()
        refreshLiveSnapshotLocked()
        session.promotionJob?.cancel()
        session.promotionJob = null
    }

    private suspend fun closeCurrentSessionLocked(
        session: ActiveSession,
        finalStatus: SessionStatus
    ) {
        session.captureJob?.cancel()
        session.promotionJob?.cancel()
        session.overlayTimeoutJob?.cancel()
        session.captureJob = null
        session.promotionJob = null
        session.overlayTimeoutJob = null
        activeSession = null
        cachedLiveSnapshot = null

        val nowEpoch = timeProvider.nowMs()
        val durationMs = (timeProvider.elapsedRealtimeMs() - session.startedElapsedMs)
            .coerceAtLeast(0L)

        if (!session.isCommitted) {
            if (durationMs >= config.minSessionDurationMs && session.stagedFrames.isNotEmpty()) {
                promoteActiveSessionLocked(session, nowEpoch)
            } else {
                withContext(ioDispatcher) {
                    fileStore.discardStaging(session.sessionId)
                }
                val stagedCount = session.stagedFrames.size
                session.stagedFrames.clear()
                statusListener(
                    "Ignored ${session.appName}: ${durationMs / 1000}s (< ${
                        config.minSessionDurationMs / 1000
                    }s min, $stagedCount staged)"
                )
                return
            }
        }

        if (session.committedFrameCount <= 0) {
            sessionRepository.deleteSession(session.sessionId)
            statusListener("Ignored ${session.appName}: 0 screenshots captured")
        } else {
            sessionRepository.finalizeSession(
                sessionId = session.sessionId,
                endedAtEpochMs = nowEpoch,
                durationMs = durationMs,
                frameCount = session.committedFrameCount,
                coverFrameRelativePath = session.committedCoverPath,
                status = finalStatus
            )
            statusListener(
                "Saved ${session.appName}: ${durationMs / 1000}s (${session.committedFrameCount} shots)"
            )
        }
    }
}
