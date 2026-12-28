package com.integrate.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.LauncherApps
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.UserManager
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityWindowInfo
import android.view.inputmethod.InputMethodManager
import com.integrate.app.service.AccessibilityScreenshotCapturer
import com.integrate.app.service.ForegroundWindowResolver
import com.integrate.app.service.MonitoringDiagnostics
import com.integrate.app.service.ObservedWindow
import com.integrate.app.service.ScreenshotCaptureResult
import com.integrate.app.service.SessionLifecycleCoordinator
import com.integrate.app.service.SystemTimeProvider
import com.integrate.app.service.WindowResolution
import com.integrate.app.service.WindowSnapshot
import com.integrate.core.LiveSessionSnapshot
import com.integrate.core.RemoteAccessibilityService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Single unified AccessibilityService combining:
 * 1) Integ®ate-RP remote control & gesture injection (RemoteAccessibilityService)
 * 2) Local keystroke/input `.txt` output inspected in the dashboard LOG workspace
 * 3) Parental tracking session screenshot capture & staging for the T workspace
 */
class UnifiedAccessibilityService : RemoteAccessibilityService() {

    private var captureExecutor: ExecutorService? = null
    private var serviceScope: CoroutineScope? = null
    private var capturer: AccessibilityScreenshotCapturer? = null
    private var coordinator: SessionLifecycleCoordinator? = null

    private val appLabelCache = ConcurrentHashMap<String, String>()
    private var screenReceiverRegistered = false
    private var tornDown = false

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val activeCoordinator = coordinator ?: return
            val activeScope = serviceScope ?: return
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    activeScope.launch {
                        activeCoordinator.onScreenOff()
                    }
                }
                Intent.ACTION_USER_PRESENT, Intent.ACTION_SCREEN_ON -> {
                    evaluateCurrentForeground(eventPackageName = null)
                }
            }
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        tornDown = false
        activeMonitorInstance = this

        val info = serviceInfo ?: AccessibilityServiceInfo()
        info.eventTypes = info.eventTypes or
            AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED or
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED or
            AccessibilityEvent.TYPE_WINDOWS_CHANGED
        info.feedbackType = AccessibilityServiceInfo.FEEDBACK_GENERIC
        info.flags = info.flags or
            AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS or
            AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS or
            AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        serviceInfo = info

        val container = (application as IntegrateApplication).container
        val bgScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val capExec = Executors.newSingleThreadExecutor()
        val screenshotCapturer = AccessibilityScreenshotCapturer(this, capExec)

        val lifecycleCoordinator = SessionLifecycleCoordinator(
            scope = bgScope,
            ioDispatcher = Dispatchers.IO,
            configProvider = { container.trackingSettingsRepository.config.value },
            timeProvider = SystemTimeProvider,
            fileStore = container.sessionFileStore,
            sessionRepository = container.sessionRepository,
            trackedPackagesProvider = { container.trackedAppRepository.awaitTrackedPackageNames() },
            appNameResolver = { pkg -> resolveAppLabel(pkg) },
            captureRequester = { sessionId -> requestCapture(sessionId) },
            ownPackageName = packageName,
            statusListener = { detail -> MonitoringDiagnostics.setStatusDetail(detail) }
        )

        captureExecutor = capExec
        serviceScope = bgScope
        capturer = screenshotCapturer
        coordinator = lifecycleCoordinator

        bgScope.launch(Dispatchers.IO) {
            runCatching { container.sessionFileStore.cleanupOrphanedStaging() }
        }

        registerScreenReceiver()
        MonitoringDiagnostics.setStatusDetail("Ready — waiting for tracked app")
        evaluateCurrentForeground(eventPackageName = null)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        super.onAccessibilityEvent(event)
        if (event == null) return

        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED,
            AccessibilityEvent.TYPE_WINDOWS_CHANGED -> {
                if (coordinator != null) {
                    evaluateCurrentForeground(event.packageName?.toString())
                }
            }
        }
    }

    private fun evaluateCurrentForeground(eventPackageName: String?) {
        val activeCoordinator = coordinator ?: return
        val activeScope = serviceScope ?: return
        val imePackages = getEnabledImePackages()
        val windowSnapshot = inspectActiveWindows(imePackages)

        val resolution = ForegroundWindowResolver.resolve(
            eventPackageName = eventPackageName,
            topAppWindowPackage = windowSnapshot.topAppPackage,
            isSystemOverlayCovering = windowSnapshot.isSystemOverlayCovering,
            imePackages = imePackages,
            ownPackageName = packageName
        )

        activeScope.launch {
            when (resolution) {
                is WindowResolution.ForegroundApp -> {
                    MonitoringDiagnostics.setLastForegroundPackage(resolution.packageName)
                    if (resolution.packageName != packageName) {
                        val label = resolveAppLabel(resolution.packageName)
                        val container = (application as IntegrateApplication).container
                        container.detectedAppsStore.recordDetectedApp(resolution.packageName, label)
                    }
                    activeCoordinator.onForegroundAppChanged(resolution.packageName)
                }
                WindowResolution.TransientOverlay -> {
                    activeCoordinator.onTransientSystemOverlay()
                }
                WindowResolution.Ignore -> Unit
            }
        }
    }

    private fun requestCapture(sessionId: String) {
        val activeCapturer = capturer ?: return
        val activeCoordinator = coordinator ?: return
        val activeScope = serviceScope ?: return

        activeCapturer.capture { result ->
            when (result) {
                is ScreenshotCaptureResult.Success -> {
                    val capturedAt = SystemTimeProvider.nowMs()
                    activeScope.launch {
                        activeCoordinator.onBitmapCaptured(
                            sessionId = sessionId,
                            bitmap = result.bitmap,
                            capturedAtEpochMs = capturedAt
                        )
                    }
                }
                is ScreenshotCaptureResult.Failure -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        when (result.errorCode) {
                            AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT -> Unit
                            AccessibilityService.ERROR_TAKE_SCREENSHOT_SECURE_WINDOW -> {
                                MonitoringDiagnostics.setStatusDetail(
                                    "Frame skipped: protected screen (FLAG_SECURE)"
                                )
                            }
                            else -> {
                                Log.w(TAG, "takeScreenshot failed with code=${result.errorCode}")
                                MonitoringDiagnostics.setStatusDetail(
                                    "Screenshot failed (error code ${result.errorCode})"
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    private fun inspectActiveWindows(imePackages: Set<String>): WindowSnapshot {
        val currentWindows = runCatching { windows }.getOrNull().orEmpty()
        val observed = currentWindows.mapNotNull { window ->
            val pkg = extractWindowPackage(window) ?: return@mapNotNull null
            ObservedWindow(
                packageName = pkg,
                isApplicationWindow = window.type == AccessibilityWindowInfo.TYPE_APPLICATION,
                isSystemWindow = window.type == AccessibilityWindowInfo.TYPE_SYSTEM,
                isFocused = window.isFocused,
                isActive = window.isActive,
                layer = window.layer
            )
        }

        val rootPackage = runCatching { rootInActiveWindow }.getOrNull()?.let { root ->
            val pkg = root.packageName?.toString()
            @Suppress("DEPRECATION")
            runCatching { root.recycle() }
            pkg
        }

        return ForegroundWindowResolver.snapshotFromWindows(
            windows = observed,
            rootInActiveWindowPackage = rootPackage,
            imePackages = imePackages
        )
    }

    private fun extractWindowPackage(window: AccessibilityWindowInfo): String? {
        val root = runCatching { window.root }.getOrNull() ?: return null
        val pkg = root.packageName?.toString()
        @Suppress("DEPRECATION")
        runCatching { root.recycle() }
        return pkg
    }

    private fun getEnabledImePackages(): Set<String> {
        val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            ?: return emptySet()
        return runCatching {
            imm.enabledInputMethodList.mapTo(mutableSetOf()) { it.packageName }
        }.getOrDefault(emptySet())
    }

    private fun resolveAppLabel(targetPackage: String): String {
        appLabelCache[targetPackage]?.let { return it }
        val resolved = runCatching {
            val appInfo = packageManager.getApplicationInfo(targetPackage, 0)
            packageManager.getApplicationLabel(appInfo).toString()
        }.getOrElse {
            resolveLabelAcrossProfiles(targetPackage) ?: targetPackage
        }
        appLabelCache[targetPackage] = resolved
        return resolved
    }

    private fun resolveLabelAcrossProfiles(targetPackage: String): String? {
        val launcherApps = getSystemService(LauncherApps::class.java) ?: return null
        val userManager = getSystemService(UserManager::class.java)
        val profiles = buildList {
            runCatching { launcherApps.profiles }.getOrNull()?.let(::addAll)
            runCatching { userManager?.userProfiles }.getOrNull()?.let(::addAll)
        }.distinct()
        for (profile in profiles) {
            val match = runCatching {
                launcherApps.getActivityList(targetPackage, profile).firstOrNull()
            }.getOrNull()
            val label = match?.label?.toString()?.trim()
            if (!label.isNullOrEmpty()) return label
        }
        return null
    }

    private fun registerScreenReceiver() {
        if (screenReceiverRegistered) return
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("UnspecifiedRegisterReceiverFlag")
                registerReceiver(screenReceiver, filter)
            }
            screenReceiverRegistered = true
        }.onFailure { error ->
            Log.w(TAG, "Failed to register screen state receiver", error)
        }
    }

    override fun onInterrupt() {
        super.onInterrupt()
    }

    override fun onUnbind(intent: Intent?): Boolean {
        tearDown()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        tearDown()
        super.onDestroy()
    }

    private fun tearDown() {
        if (tornDown) return
        tornDown = true
        if (activeMonitorInstance === this) {
            activeMonitorInstance = null
        }
        if (screenReceiverRegistered) {
            runCatching { unregisterReceiver(screenReceiver) }
            screenReceiverRegistered = false
        }
        val activeCoordinator = coordinator
        val activeScope = serviceScope
        val activeCaptureExec = captureExecutor
        coordinator = null
        capturer = null
        serviceScope = null
        captureExecutor = null

        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            withContext(NonCancellable) {
                runCatching { activeCoordinator?.onServiceDestroyed() }
            }
            runCatching { activeScope?.cancel() }
            runCatching { activeCaptureExec?.shutdownNow() }
        }
    }

    companion object {
        private const val TAG = "UnifiedAccService"

        @Volatile
        private var activeMonitorInstance: UnifiedAccessibilityService? = null

        fun refreshForegroundTracking() {
            val svc = activeMonitorInstance ?: return
            Handler(Looper.getMainLooper()).post {
                runCatching { svc.evaluateCurrentForeground(eventPackageName = null) }
            }
        }

        fun getActiveSessionId(): String? {
            return activeMonitorInstance?.coordinator?.currentSessionId()
        }

        fun getLiveSessionSnapshot(): LiveSessionSnapshot? {
            return activeMonitorInstance?.coordinator?.getLiveSessionSnapshot()
        }

        suspend fun discardSessionIfActive(sessionId: String) {
            activeMonitorInstance?.coordinator?.discardSessionIfActive(sessionId)
        }
    }
}
