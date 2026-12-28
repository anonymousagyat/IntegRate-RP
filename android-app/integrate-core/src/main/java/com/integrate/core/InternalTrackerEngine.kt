package com.integrate.core

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.graphics.Bitmap
import android.os.Build
import android.os.SystemClock
import android.util.Log
import android.view.Display
import android.view.accessibility.AccessibilityWindowInfo
import android.view.inputmethod.InputMethodManager
import androidx.annotation.RequiresApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Built-in zero-dependency Tracker engine inside `:integrate-core`.
 * Automatically activates when `IntegrateTrackingBridge.isRegistered()` is false so
 * integrated host apps support parent-control WebP session captures out of the box.
 */
internal object InternalTrackerEngine {

    private const val TAG = "InternalTrackerEngine"
    private const val STAGING_DIR = "sessions_staging"
    private const val SESSIONS_DIR = "sessions"
    private const val MIN_SESSION_DURATION_MS = 30_000L
    private const val CAPTURE_INTERVAL_MS = 2_500L
    private const val INITIAL_CAPTURE_DELAY_MS = 1_000L
    private const val SYSTEM_OVERLAY_GRACE_MS = 3_000L
    private const val MAX_IMAGE_WIDTH_PX = 1080
    private const val WEBP_QUALITY = 75

    private val SYSTEM_OVERLAY_PACKAGES = setOf(
        "com.android.systemui",
        "com.android.permissioncontroller",
        "com.google.android.permissioncontroller"
    )

    private data class ActiveSession(
        val sessionId: String,
        val packageName: String,
        val appName: String,
        val startedAtEpochMs: Long,
        val startedElapsedMs: Long,
        var lastCaptureMs: Long = startedAtEpochMs,
        var isCommitted: Boolean = false,
        var isPausedForOverlay: Boolean = false,
        var nextSequenceIndex: Int = 0,
        val stagedFrames: MutableList<LiveFrameSnapshot> = mutableListOf(),
        var captureJob: Job? = null,
        var promotionJob: Job? = null,
        var overlayTimeoutJob: Job? = null
    )

    private val mutex = Mutex()
    private val appLabelCache = ConcurrentHashMap<String, String>()

    @Volatile private var engineScope: CoroutineScope? = null
    @Volatile private var captureExecutor: ExecutorService? = null
    @Volatile private var activeSession: ActiveSession? = null
    @Volatile private var liveSnapshot: LiveSessionSnapshot? = null
    @Volatile private var initializedOnce = false

    fun isEnabledForCore(context: Context): Boolean {
        if (IntegrateTrackingBridge.isRegistered()) return false
        if (!IntegrateRpSdk.isTrackerEnabled(context)) return false
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
    }

    fun getLiveSessionSnapshot(): LiveSessionSnapshot? {
        return liveSnapshot
    }

    fun onServiceConnected(service: RemoteAccessibilityService) {
        if (!isEnabledForCore(service)) return
        val appContext = service.applicationContext
        ensureInfrastructure(appContext)
        engineScope?.launch(Dispatchers.IO) {
            runCatching {
                InternalTrackerDatabase.getInstance(appContext).finalizeOrphanedActiveSessions()
                val stagingRoot = File(appContext.filesDir, STAGING_DIR)
                if (stagingRoot.exists()) {
                    stagingRoot.listFiles()?.forEach { child ->
                        runCatching { child.deleteRecursively() }
                    }
                }
            }
            refreshForegroundEvaluation(service, null)
        }
    }

    fun refreshForegroundEvaluation(service: RemoteAccessibilityService, eventPkg: String?) {
        if (!isEnabledForCore(service)) return
        val appContext = service.applicationContext
        ensureInfrastructure(appContext)
        val resolution = resolveForegroundWindow(service, eventPkg)
        engineScope?.launch {
            handleWindowResolution(service, resolution)
        }
    }

    fun onScreenOff(context: Context) {
        val appContext = context.applicationContext
        val scope = engineScope ?: return
        scope.launch {
            mutex.withLock {
                val current = activeSession ?: return@withLock
                closeSessionLocked(appContext, current, "COMPLETED")
            }
        }
    }

    fun onServiceDestroyed(context: Context) {
        val appContext = context.applicationContext
        val prevScope = engineScope
        val prevExec = captureExecutor
        engineScope = null
        captureExecutor = null
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            withContext(NonCancellable) {
                mutex.withLock {
                    val current = activeSession
                    if (current != null) {
                        closeSessionLocked(appContext, current, "INTERRUPTED")
                    }
                }
            }
            runCatching { prevScope?.cancel() }
            runCatching { prevExec?.shutdownNow() }
        }
    }

    suspend fun discardSessionIfActive(context: Context, sessionId: String) {
        val appContext = context.applicationContext
        mutex.withLock {
            val current = activeSession ?: return@withLock
            if (current.sessionId != sessionId) return@withLock
            current.captureJob?.cancel()
            current.promotionJob?.cancel()
            current.overlayTimeoutJob?.cancel()
            current.stagedFrames.clear()
            activeSession = null
            liveSnapshot = null
            withContext(Dispatchers.IO) {
                File(appContext.filesDir, "$STAGING_DIR/$sessionId").deleteRecursively()
                File(appContext.filesDir, "$SESSIONS_DIR/$sessionId").deleteRecursively()
            }
        }
    }

    private fun ensureInfrastructure(appContext: Context) {
        if (engineScope == null) {
            engineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        }
        if (captureExecutor == null || captureExecutor?.isShutdown == true) {
            captureExecutor = Executors.newSingleThreadExecutor()
        }
        if (!initializedOnce) {
            initializedOnce = true
            InternalTrackerDatabase.getInstance(appContext)
        }
    }

    private sealed interface CoreWindowResolution {
        data class ForegroundApp(val packageName: String) : CoreWindowResolution
        data object TransientOverlay : CoreWindowResolution
        data object Ignore : CoreWindowResolution
    }

    private fun resolveForegroundWindow(
        service: RemoteAccessibilityService,
        eventPkg: String?
    ): CoreWindowResolution {
        val imePackages = try {
            val imm = service.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            imm?.enabledInputMethodList?.mapTo(HashSet()) { it.packageName } ?: emptySet()
        } catch (_: Throwable) {
            emptySet()
        }

        val currentWindows = runCatching { service.windows }.getOrNull().orEmpty()
        var bestFocusedPkg: String? = null
        var bestFocusedLayer = Int.MIN_VALUE
        var bestActivePkg: String? = null
        var bestActiveLayer = Int.MIN_VALUE
        var bestAnyAppPkg: String? = null
        var bestAnyAppLayer = Int.MIN_VALUE
        var focusedSystemOverlay = false

        for (win in currentWindows) {
            val root = runCatching { win.root }.getOrNull() ?: continue
            val pkg = root.packageName?.toString()
            @Suppress("DEPRECATION")
            runCatching { root.recycle() }
            if (pkg.isNullOrBlank()) continue

            if (win.type == AccessibilityWindowInfo.TYPE_SYSTEM &&
                pkg in SYSTEM_OVERLAY_PACKAGES &&
                (win.isFocused || win.isActive)
            ) {
                focusedSystemOverlay = true
            }

            if (win.type == AccessibilityWindowInfo.TYPE_APPLICATION && pkg !in imePackages) {
                if (win.isFocused && win.layer >= bestFocusedLayer) {
                    bestFocusedLayer = win.layer
                    bestFocusedPkg = pkg
                }
                if (win.isActive && win.layer >= bestActiveLayer) {
                    bestActiveLayer = win.layer
                    bestActivePkg = pkg
                }
                if (win.layer >= bestAnyAppLayer) {
                    bestAnyAppLayer = win.layer
                    bestAnyAppPkg = pkg
                }
            }
        }

        val rootPkg = runCatching { service.rootInActiveWindow }.getOrNull()?.let { root ->
            val p = root.packageName?.toString()
            @Suppress("DEPRECATION")
            runCatching { root.recycle() }
            p
        }

        val topAppPkg = bestFocusedPkg ?: bestActivePkg ?: bestAnyAppPkg
            ?: rootPkg?.takeIf { it !in imePackages && it !in SYSTEM_OVERLAY_PACKAGES }
        val overlayCovering = focusedSystemOverlay || (rootPkg != null && rootPkg in SYSTEM_OVERLAY_PACKAGES)

        if (overlayCovering) return CoreWindowResolution.TransientOverlay
        if (eventPkg != null && eventPkg in imePackages) return CoreWindowResolution.Ignore
        if (topAppPkg != null) {
            return when {
                topAppPkg in imePackages -> CoreWindowResolution.Ignore
                topAppPkg in SYSTEM_OVERLAY_PACKAGES -> CoreWindowResolution.TransientOverlay
                else -> CoreWindowResolution.ForegroundApp(topAppPkg)
            }
        }
        if (eventPkg.isNullOrBlank()) return CoreWindowResolution.Ignore
        return if (eventPkg in SYSTEM_OVERLAY_PACKAGES) {
            CoreWindowResolution.TransientOverlay
        } else {
            CoreWindowResolution.ForegroundApp(eventPkg)
        }
    }

    private suspend fun handleWindowResolution(
        service: RemoteAccessibilityService,
        resolution: CoreWindowResolution
    ) {
        val appContext = service.applicationContext
        mutex.withLock {
            val current = activeSession
            when (resolution) {
                is CoreWindowResolution.ForegroundApp -> {
                    val pkg = resolution.packageName
                    if (current != null && current.packageName == pkg) {
                        current.overlayTimeoutJob?.cancel()
                        current.overlayTimeoutJob = null
                        if (current.isPausedForOverlay) {
                            current.isPausedForOverlay = false
                            startCaptureLoopLocked(service, current, immediateFirst = true)
                        }
                        return
                    }
                    if (current != null) {
                        closeSessionLocked(appContext, current, "COMPLETED")
                    }
                    val trackedPackages = AppUsageTracker.getTrackedPackages(appContext)
                    if (pkg != appContext.packageName && pkg in trackedPackages) {
                        startProvisionalSessionLocked(service, pkg)
                    }
                }

                CoreWindowResolution.TransientOverlay -> {
                    if (current == null || current.isPausedForOverlay) return
                    current.isPausedForOverlay = true
                    current.captureJob?.cancel()
                    current.captureJob = null
                    val targetSessionId = current.sessionId
                    current.overlayTimeoutJob?.cancel()
                    current.overlayTimeoutJob = engineScope?.launch {
                        delay(SYSTEM_OVERLAY_GRACE_MS)
                        mutex.withLock {
                            val latest = activeSession
                            if (latest != null && latest.sessionId == targetSessionId && latest.isPausedForOverlay) {
                                closeSessionLocked(appContext, latest, "COMPLETED")
                            }
                        }
                    }
                }

                CoreWindowResolution.Ignore -> Unit
            }
        }
    }

    private fun startProvisionalSessionLocked(service: RemoteAccessibilityService, pkg: String) {
        val appContext = service.applicationContext
        val nowMs = System.currentTimeMillis()
        val elapsedMs = SystemClock.elapsedRealtime()
        val sessionId = UUID.randomUUID().toString()
        val appName = resolveAppLabel(appContext, pkg)

        val session = ActiveSession(
            sessionId = sessionId,
            packageName = pkg,
            appName = appName,
            startedAtEpochMs = nowMs,
            startedElapsedMs = elapsedMs
        )
        activeSession = session
        liveSnapshot = null

        val targetSessionId = sessionId
        session.promotionJob = engineScope?.launch {
            delay(MIN_SESSION_DURATION_MS)
            mutex.withLock {
                val latest = activeSession
                if (latest != null &&
                    latest.sessionId == targetSessionId &&
                    !latest.isCommitted &&
                    !latest.isPausedForOverlay &&
                    latest.stagedFrames.isNotEmpty()
                ) {
                    promoteSessionLocked(appContext, latest, System.currentTimeMillis())
                }
            }
        }

        startCaptureLoopLocked(service, session, immediateFirst = false)
        Log.i(TAG, "Started built-in Tracker session $sessionId for $pkg ($appName)")
    }

    private fun startCaptureLoopLocked(
        service: RemoteAccessibilityService,
        session: ActiveSession,
        immediateFirst: Boolean
    ) {
        session.captureJob?.cancel()
        val targetSessionId = session.sessionId
        session.captureJob = engineScope?.launch {
            if (!immediateFirst) {
                delay(INITIAL_CAPTURE_DELAY_MS)
            }
            while (isActive) {
                val stillActive = mutex.withLock {
                    val cur = activeSession
                    cur != null && cur.sessionId == targetSessionId && !cur.isPausedForOverlay
                }
                if (!stillActive) break

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    captureSingleScreenshot(service, targetSessionId)
                }
                delay(CAPTURE_INTERVAL_MS)
            }
        }
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private fun captureSingleScreenshot(service: RemoteAccessibilityService, targetSessionId: String) {
        val exec = captureExecutor ?: return
        val appContext = service.applicationContext
        runCatching {
            service.takeScreenshot(
                Display.DEFAULT_DISPLAY,
                exec,
                object : AccessibilityService.TakeScreenshotCallback {
                    override fun onSuccess(screenshot: AccessibilityService.ScreenshotResult) {
                        val hwBuffer = screenshot.hardwareBuffer
                        var hwBitmap: Bitmap? = null
                        var softBitmap: Bitmap? = null
                        try {
                            hwBitmap = Bitmap.wrapHardwareBuffer(hwBuffer, screenshot.colorSpace)
                            softBitmap = hwBitmap?.copy(Bitmap.Config.ARGB_8888, false)
                        } catch (_: Throwable) {
                        } finally {
                            hwBitmap?.recycle()
                            runCatching { hwBuffer.close() }
                        }

                        if (softBitmap == null) return
                        val capturedMs = System.currentTimeMillis()
                        val scope = engineScope
                        if (scope == null) {
                            softBitmap.recycle()
                            return
                        }
                        scope.launch {
                            try {
                                onBitmapCaptured(appContext, targetSessionId, softBitmap, capturedMs)
                            } finally {
                                if (!softBitmap.isRecycled) softBitmap.recycle()
                            }
                        }
                    }

                    override fun onFailure(errorCode: Int) {
                        if (errorCode != AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT) {
                            Log.d(TAG, "takeScreenshot skipped/failed (code=$errorCode)")
                        }
                    }
                }
            )
        }
    }

    private suspend fun onBitmapCaptured(
        appContext: Context,
        sessionId: String,
        bitmap: Bitmap,
        capturedAtEpochMs: Long
    ) {
        mutex.withLock {
            val current = activeSession
            if (current == null || current.sessionId != sessionId || current.isPausedForOverlay) {
                return
            }

            val seq = current.nextSequenceIndex
            current.nextSequenceIndex += 1

            val frame = withContext(Dispatchers.IO) {
                saveWebpFrame(appContext, sessionId, current.isCommitted, seq, capturedAtEpochMs, bitmap)
            } ?: return

            current.lastCaptureMs = capturedAtEpochMs

            if (!current.isCommitted) {
                current.stagedFrames += frame
                refreshLiveSnapshotLocked()
                val elapsedMs = (SystemClock.elapsedRealtime() - current.startedElapsedMs).coerceAtLeast(0L)
                if (elapsedMs >= MIN_SESSION_DURATION_MS && current.stagedFrames.isNotEmpty()) {
                    promoteSessionLocked(appContext, current, capturedAtEpochMs)
                }
            } else {
                withContext(Dispatchers.IO) {
                    InternalTrackerDatabase.getInstance(appContext).appendCommittedFrame(
                        sessionId = current.sessionId,
                        startedAtEpochMs = current.startedAtEpochMs,
                        frame = frame
                    )
                }
            }
        }
    }

    private fun saveWebpFrame(
        appContext: Context,
        sessionId: String,
        isCommitted: Boolean,
        seq: Int,
        capturedAtEpochMs: Long,
        bitmap: Bitmap
    ): LiveFrameSnapshot? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
        val subFolder = if (isCommitted) SESSIONS_DIR else STAGING_DIR
        val dir = File(appContext.filesDir, "$subFolder/$sessionId").apply { mkdirs() }
        val fileName = "frame_%05d.webp".format(seq)
        val outFile = File(dir, fileName)
        var scaled: Bitmap? = null
        return try {
            val targetBitmap = if (bitmap.width > MAX_IMAGE_WIDTH_PX) {
                val ratio = MAX_IMAGE_WIDTH_PX.toFloat() / bitmap.width.toFloat()
                val targetH = (bitmap.height * ratio).toInt().coerceAtLeast(1)
                Bitmap.createScaledBitmap(bitmap, MAX_IMAGE_WIDTH_PX, targetH, true).also { scaled = it }
            } else {
                bitmap
            }
            FileOutputStream(outFile, false).use { fos ->
                targetBitmap.compress(Bitmap.CompressFormat.WEBP_LOSSY, WEBP_QUALITY, fos)
                fos.flush()
            }
            LiveFrameSnapshot(
                sequenceIndex = seq,
                capturedAtEpochMs = capturedAtEpochMs,
                relativeFilePath = "$subFolder/$sessionId/$fileName",
                widthPx = targetBitmap.width,
                heightPx = targetBitmap.height,
                fileSizeBytes = outFile.length()
            )
        } catch (t: Throwable) {
            Log.w(TAG, "Failed writing WebP frame: ${t.message}")
            runCatching { outFile.delete() }
            null
        } finally {
            if (scaled != null && scaled !== bitmap && scaled?.isRecycled == false) {
                scaled?.recycle()
            }
        }
    }

    private suspend fun promoteSessionLocked(
        appContext: Context,
        session: ActiveSession,
        endedAtEpochMs: Long
    ) {
        if (session.isCommitted || session.stagedFrames.isEmpty()) return
        val stagingDir = File(appContext.filesDir, "$STAGING_DIR/${session.sessionId}")
        val committedDir = File(appContext.filesDir, "$SESSIONS_DIR/${session.sessionId}")

        val promotedFrames = session.stagedFrames.map { f ->
            f.copy(
                relativeFilePath = f.relativeFilePath.replaceFirst("$STAGING_DIR/", "$SESSIONS_DIR/")
            )
        }

        withContext(Dispatchers.IO) {
            committedDir.parentFile?.mkdirs()
            if (committedDir.exists()) committedDir.deleteRecursively()
            if (stagingDir.exists() && !stagingDir.renameTo(committedDir)) {
                stagingDir.copyRecursively(committedDir, overwrite = true)
                stagingDir.deleteRecursively()
            }
            InternalTrackerDatabase.getInstance(appContext).insertSessionWithFrames(
                sessionId = session.sessionId,
                packageName = session.packageName,
                appName = session.appName,
                startedAtEpochMs = session.startedAtEpochMs,
                endedAtEpochMs = endedAtEpochMs,
                status = "ACTIVE",
                frames = promotedFrames
            )
        }

        session.isCommitted = true
        session.stagedFrames.clear()
        liveSnapshot = null
        Log.i(TAG, "Promoted built-in Tracker session ${session.sessionId} (${promotedFrames.size} frames)")
    }

    private suspend fun closeSessionLocked(
        appContext: Context,
        session: ActiveSession,
        finalStatus: String
    ) {
        session.captureJob?.cancel()
        session.promotionJob?.cancel()
        session.overlayTimeoutJob?.cancel()
        session.captureJob = null
        session.promotionJob = null
        session.overlayTimeoutJob = null

        val endMs = maxOf(System.currentTimeMillis(), session.lastCaptureMs)
        val elapsedMs = (SystemClock.elapsedRealtime() - session.startedElapsedMs).coerceAtLeast(0L)

        if (!session.isCommitted && elapsedMs >= MIN_SESSION_DURATION_MS && session.stagedFrames.isNotEmpty()) {
            promoteSessionLocked(appContext, session, endMs)
        }

        if (session.isCommitted) {
            withContext(Dispatchers.IO) {
                InternalTrackerDatabase.getInstance(appContext).finalizeSession(
                    sessionId = session.sessionId,
                    startedAtEpochMs = session.startedAtEpochMs,
                    endedAtEpochMs = endMs,
                    status = finalStatus
                )
            }
        } else {
            session.stagedFrames.clear()
            withContext(Dispatchers.IO) {
                File(appContext.filesDir, "$STAGING_DIR/${session.sessionId}").deleteRecursively()
            }
        }

        if (activeSession === session) {
            activeSession = null
        }
        liveSnapshot = null
    }

    private fun refreshLiveSnapshotLocked() {
        val current = activeSession
        liveSnapshot = if (current == null || current.isCommitted || current.stagedFrames.isEmpty()) {
            null
        } else {
            val endMs = current.stagedFrames.maxOfOrNull { it.capturedAtEpochMs } ?: current.startedAtEpochMs
            LiveSessionSnapshot(
                sessionId = current.sessionId,
                packageName = current.packageName,
                appName = current.appName,
                startedAtEpochMs = current.startedAtEpochMs,
                endedAtEpochMs = endMs,
                frames = current.stagedFrames.toList(),
                status = "LIVE"
            )
        }
    }

    private fun resolveAppLabel(context: Context, pkg: String): String {
        appLabelCache[pkg]?.let { return it }
        val resolved = runCatching {
            val pm = context.packageManager
            val info = pm.getApplicationInfo(pkg, 0)
            pm.getApplicationLabel(info).toString()
        }.getOrDefault(pkg)
        appLabelCache[pkg] = resolved
        return resolved
    }
}
