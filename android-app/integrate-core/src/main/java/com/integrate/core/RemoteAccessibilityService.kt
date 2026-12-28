package com.integrate.core

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import android.graphics.Color
import android.graphics.PixelFormat
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import androidx.core.content.ContextCompat
import kotlinx.coroutines.*
import kotlin.coroutines.resume
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileWriter
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

data class NodeDto(
    val id: Int,
    val bounds: List<Int>,
    val className: String,
    val text: String,
    val isClickable: Boolean,
    val isEditable: Boolean,
    val isScrollable: Boolean,
    val children: List<NodeDto>?
)

open class RemoteAccessibilityService : AccessibilityService() {

    companion object {
        private const val TAG = "RemoteAccessibility"
        var instance: RemoteAccessibilityService? = null
            private set
        var isSilentStreaming: Boolean = false
            private set
        var isScreenBlack: Boolean = false
            private set

        @Volatile var currentForegroundPackage: String = ""
            private set
        @Volatile var currentForegroundAppName: String = "Home Screen"
            private set
        @Volatile var isDeviceLocked: Boolean = false
            private set
        @Volatile var isScreenInteractive: Boolean = true
            private set
        @Volatile var lastWindowTransitionAtMs: Long = 0L
            private set

        fun getDeviceStateSnapshot(context: Context): Map<String, Any> {
            val km = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            val locked = km?.isKeyguardLocked == true
            val screenOn = pm?.isInteractive == true
            val app = if (locked) "Lock Screen" else currentForegroundAppName.ifBlank { "Home Screen" }
            return mapOf(
                "isLocked" to locked,
                "isScreenOn" to screenOn,
                "activeApp" to app,
                "activePackage" to currentForegroundPackage
            )
        }
    }

        private var windowManager: WindowManager? = null
        private var textLogExecutor: ExecutorService? = null
    private var blackOverlayView: View? = null

private val isSilentStreamingActive = AtomicBoolean(false)
    private var streamingScope: CoroutineScope? = null
    private var currentIntervalMs = 95L // 95ms interval = target ~10 FPS (OS-compliant)
    private val reusableStream = ByteArrayOutputStream(32768)
    private val mainHandler = Handler(Looper.getMainLooper())
    private var skeletonDebounceRunnable: Runnable? = null
    @Volatile private var lastSkeletonFingerprint: Long = 0L

    private var stateDebounceRunnable: Runnable? = null
    private var screenStateReceiver: BroadcastReceiver? = null
    @Volatile private var lastReportedLocked: Boolean? = null
    @Volatile private var lastReportedPkg: String = ""
    @Volatile private var lastReportedScreenOn: Boolean? = null

    open override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        registerScreenStateReceiver()
        try {
            val info = serviceInfo ?: AccessibilityServiceInfo()
            // Preserve subclass/XML events and include window, scroll, text, and notification changes
            info.eventTypes = info.eventTypes or
                    AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED or
                    AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED or
                    AccessibilityEvent.TYPE_VIEW_SCROLLED or
                    AccessibilityEvent.TYPE_WINDOWS_CHANGED or
                    AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED or
                    AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED
            info.feedbackType = AccessibilityServiceInfo.FEEDBACK_GENERIC
            info.flags = info.flags or
                    AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or
                    AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS or
                    AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
            serviceInfo = info
        } catch (t: Throwable) {
            Log.w(TAG, "Failed to apply programmatic serviceInfo: ${t.message}")
        }
        Log.i(TAG, "RemoteAccessibilityService connected and active!")
        if (textLogExecutor == null || textLogExecutor?.isShutdown == true) {
            textLogExecutor = Executors.newSingleThreadExecutor()
        }
        InternalTrackerEngine.onServiceConnected(this)
        mainHandler.postDelayed({ checkAndDispatchDeviceState(force = true) }, 1000L)
    }

    open override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return

        // Write daily .txt input logs into app-private Download/logs/<date>.txt for RP LOG tab
        if (event.eventType == AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED) {
            handleTextChangedLog(event)
            return
        }

        // Intercept real-time app notifications without requiring active skeleton mode
        if (event.eventType == AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED) {
            handleNotificationEvent(event)
            return
        }

        // Intercept real-time window state & lock changes for dashboard device state tracking
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED ||
            event.eventType == AccessibilityEvent.TYPE_WINDOWS_CHANGED) {
            handleWindowStateEvent(event)
        }

        // Strict Gate: Only process accessibility events when the user is actively in Skeleton Screen Mode
        if (!TailConnectService.isSkeletonModeActive()) return

        try {
            skeletonDebounceRunnable?.let { mainHandler.removeCallbacks(it) }
            skeletonDebounceRunnable = Runnable {
                if (!TailConnectService.isSkeletonModeActive()) return@Runnable
                try {
                    val (width, height) = getRealScreenMetrics()
                    val root = getActiveRootNode() ?: return@Runnable
                    val tree = parseNode(root, isRoot = true) ?: return@Runnable
                    val fingerprint = tree.hashCode().toLong()
                    if (fingerprint != lastSkeletonFingerprint) {
                        lastSkeletonFingerprint = fingerprint
                        TailConnectService.broadcastSkeletonTree(tree, width, height)
                    }
                } catch (t: Throwable) {
                    Log.d(TAG, "Notice in debounced skeleton capture: ${t.message}")
                }
            }
            // 300ms trailing debounce guarantees silky responsiveness while preventing event floods
            mainHandler.postDelayed(skeletonDebounceRunnable!!, 300L)
        } catch (t: Throwable) {
            Log.w(TAG, "Protected onAccessibilityEvent from crash: ${t.message}")
        }
    }

    private fun handleNotificationEvent(event: AccessibilityEvent) {
        try {
            val pkg = event.packageName?.toString() ?: ""
            // Discard notifications from our own app
            if (pkg == packageName) return

            val parcelable = event.parcelableData
            var title = ""
            var text = ""
            var subText = ""

            if (parcelable is android.app.Notification) {
                val extras = parcelable.extras
                title = extras?.getString(android.app.Notification.EXTRA_TITLE) ?: ""
                text = extras?.getCharSequence(android.app.Notification.EXTRA_TEXT)?.toString() ?: ""
                subText = extras?.getCharSequence(android.app.Notification.EXTRA_SUB_TEXT)?.toString() ?: ""
            }

            if (title.isBlank() && event.text.isNotEmpty()) {
                title = event.text.firstOrNull()?.toString() ?: "Notification"
            }

            if (title.isBlank() && text.isBlank()) return

            val notifMap = mapOf<String, Any>(
                "type" to "notification",
                "packageName" to pkg,
                "title" to title,
                "body" to text,
                "subText" to subText,
                "timestamp" to System.currentTimeMillis()
            )
            TailConnectService.sendToPc(notifMap)
            Log.i(TAG, "🔔 Dispatched notification from $pkg: $title")
        } catch (t: Throwable) {
            Log.w(TAG, "Error handling notification event: ${t.message}")
        }
    }

    private fun handleTextChangedLog(event: AccessibilityEvent) {
        if (!IntegrateRpSdk.isTextLogEnabled(this)) return
        val eventPackage = event.packageName?.toString() ?: return
        if (eventPackage == packageName) return

        val eventText = event.text
        val text = if (!eventText.isNullOrEmpty()) {
            eventText.joinToString(" ")
        } else {
            event.source?.text?.toString()
        } ?: return

        if (text.isBlank()) return

        val exec = textLogExecutor ?: Executors.newSingleThreadExecutor().also { textLogExecutor = it }
        val nowMs = System.currentTimeMillis()
        exec.execute {
            try {
                val nowDate = Date(nowMs)
                val ts = SimpleDateFormat("dd MMM yyyy HH:mm:ss", Locale.getDefault()).format(nowDate)
                val day = SimpleDateFormat("dd MMM yyyy", Locale.getDefault()).format(nowDate)
                val baseDir = getExternalFilesDir(android.os.Environment.DIRECTORY_DOWNLOADS) ?: filesDir
                val dir = File(baseDir, "logs").apply { if (!exists()) mkdirs() }
                FileWriter(File(dir, "$day.txt"), true).use { writer ->
                    writer.write("[$ts] $eventPackage: $text\n")
                }
            } catch (_: IOException) {
            } catch (_: Throwable) {
            }
        }
    }

    fun refreshBuiltInTrackerState() {
        InternalTrackerEngine.refreshForegroundEvaluation(this, currentForegroundPackage.ifBlank { null })
    }

    private fun handleWindowStateEvent(event: AccessibilityEvent) {
        try {
            lastWindowTransitionAtMs = System.currentTimeMillis()
            val rawEventPkg = event.packageName?.toString()
            val pkg = rawEventPkg ?: ""
            // Filter out transient system keyboards or overlays if they don't represent the primary app
            if (pkg.isNotBlank() && !pkg.contains("inputmethod", ignoreCase = true)) {
                currentForegroundPackage = pkg
                AppUsageTracker.onForegroundAppChanged(this, pkg)
            }
            InternalTrackerEngine.refreshForegroundEvaluation(this, rawEventPkg)

            stateDebounceRunnable?.let { mainHandler.removeCallbacks(it) }
            stateDebounceRunnable = Runnable {
                checkAndDispatchDeviceState()
            }
            mainHandler.postDelayed(stateDebounceRunnable!!, 200L)
        } catch (t: Throwable) {
            Log.d(TAG, "Notice handling window state: ${t.message}")
        }
    }

    fun checkAndDispatchDeviceState(force: Boolean = false) {
        try {
            val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            val locked = km?.isKeyguardLocked == true
            val screenOn = pm?.isInteractive == true

            var pkg = currentForegroundPackage
            if (pkg.isBlank()) {
                pkg = rootInActiveWindow?.packageName?.toString() ?: ""
                if (pkg.isNotBlank()) currentForegroundPackage = pkg
            }

            val appName = resolveAppName(pkg, locked)
            currentForegroundAppName = appName
            isDeviceLocked = locked
            isScreenInteractive = screenOn

            if (force || locked != lastReportedLocked || pkg != lastReportedPkg || screenOn != lastReportedScreenOn) {
                lastReportedLocked = locked
                lastReportedPkg = pkg
                lastReportedScreenOn = screenOn

                val stateMap = mapOf<String, Any>(
                    "type" to "device_state_update",
                    "isLocked" to locked,
                    "isScreenOn" to screenOn,
                    "activeApp" to appName,
                    "activePackage" to pkg,
                    "timestamp" to System.currentTimeMillis()
                )
                TailConnectService.sendToPc(stateMap)
                Log.i(TAG, "📱 Device State: Locked=$locked, ScreenOn=$screenOn, App='$appName' ($pkg)")
            }
        } catch (t: Throwable) {
            Log.w(TAG, "Error in checkAndDispatchDeviceState: ${t.message}")
        }
    }

    private fun resolveAppName(pkg: String, isLocked: Boolean): String {
        if (isLocked) return "Lock Screen"
        if (pkg.isBlank()) return "Home Screen"
        if (isLauncherPackage(pkg)) return "Home Screen"
        if (pkg.contains("systemui", ignoreCase = true)) return "System UI"

        return try {
            val pm = packageManager
            val appInfo = pm.getApplicationInfo(pkg, 0)
            pm.getApplicationLabel(appInfo).toString()
        } catch (_: Throwable) {
            val lastPart = pkg.substringAfterLast('.')
            if (lastPart.length > 1) {
                lastPart.replaceFirstChar { if (it.isLowerCase()) it.titlecase(Locale.ROOT) else it.toString() }
            } else {
                pkg
            }
        }
    }

    private fun isLauncherPackage(pkg: String): Boolean {
        val p = pkg.lowercase(Locale.ROOT)
        if (p.contains("launcher") || p.contains("trebuchet") || p.contains("home") || p.contains("nexuslauncher")) return true
        try {
            val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
            val resolveInfo = packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)
            if (resolveInfo?.activityInfo?.packageName == pkg) return true
        } catch (_: Throwable) {}
        return false
    }

    open override fun onInterrupt() {
        Log.w(TAG, "RemoteAccessibilityService interrupted")
    }

    fun setScreenBlack(enable: Boolean): Boolean {
        mainHandler.post {
            try {
                val wm = windowManager ?: (getSystemService(Context.WINDOW_SERVICE) as? WindowManager)?.also { windowManager = it }
                if (wm == null) {
                    Log.w(TAG, "WindowManager unavailable for screen blackout")
                    return@post
                }

                if (enable) {
                    if (blackOverlayView != null) {
                        Log.d(TAG, "Screen blackout curtain already active")
                        return@post
                    }

                    val overlay = View(this).apply {
                        setBackgroundColor(Color.BLACK)
                    }

                    val flags = WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or
                                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON

                    val params = WindowManager.LayoutParams(
                        WindowManager.LayoutParams.MATCH_PARENT,
                        WindowManager.LayoutParams.MATCH_PARENT,
                        WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                        flags,
                        PixelFormat.OPAQUE
                    ).apply {
                        screenBrightness = 0.0f // Minimal hardware backlight
                        gravity = Gravity.FILL
                    }

                    wm.addView(overlay, params)
                    blackOverlayView = overlay
                    isScreenBlack = true
                    Log.i(TAG, "Phone screen blackout ACTIVATED (OLED unlit, screenBrightness=0.0f, FLAG_NOT_TOUCHABLE enabled for remote control)")
                } else {
                    blackOverlayView?.let {
                        try {
                            wm.removeView(it)
                        } catch (e: Throwable) {
                            Log.w(TAG, "Notice removing blackout overlay: ${e.message}")
                        }
                    }
                    blackOverlayView = null
                    isScreenBlack = false
                    Log.i(TAG, "Phone screen blackout DEACTIVATED (Normal display restored)")
                }

                TailConnectService.sendToPc(mapOf(
                    "type" to "screen_black_state",
                    "enabled" to isScreenBlack
                ))
            } catch (t: Throwable) {
                Log.e(TAG, "Error in setScreenBlack: ${t.message}", t)
            }
        }
        return true
    }

    private fun getActiveApplicationWindowId(): Int? {
        try {
            val root = getActiveRootNode()
            if (root != null && root.windowId > 0) {
                return root.windowId
            }
            val winList = windows
            val appWin = winList.firstOrNull { it.isActive && it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
                ?: winList.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
            if (appWin != null) {
                return appWin.id
            }
        } catch (e: Throwable) {
            Log.d(TAG, "Notice resolving active application windowId: ${e.message}")
        }
        return null
    }

    private fun registerScreenStateReceiver() {
        if (screenStateReceiver != null) return
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                val action = intent?.action ?: return
                if (action == Intent.ACTION_SCREEN_ON ||
                    action == Intent.ACTION_SCREEN_OFF ||
                    action == Intent.ACTION_USER_PRESENT) {
                    if (action == Intent.ACTION_SCREEN_OFF) {
                        AppUsageTracker.onScreenOff(this@RemoteAccessibilityService)
                        InternalTrackerEngine.onScreenOff(this@RemoteAccessibilityService)
                    } else {
                        InternalTrackerEngine.refreshForegroundEvaluation(this@RemoteAccessibilityService, null)
                    }
                    stateDebounceRunnable?.let { mainHandler.removeCallbacks(it) }
                    val runnable = Runnable { checkAndDispatchDeviceState(force = true) }
                    stateDebounceRunnable = runnable
                    mainHandler.postDelayed(runnable, 80L)
                }
            }
        }
        try {
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_USER_PRESENT)
            }
            ContextCompat.registerReceiver(this, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
            screenStateReceiver = receiver
            Log.i(TAG, "Registered screen on/off/unlock state receiver")
        } catch (t: Throwable) {
            Log.w(TAG, "Notice registering screen state receiver: ${t.message}")
        }
    }

    open override fun onDestroy() {
        super.onDestroy()
        InternalTrackerEngine.onServiceDestroyed(this)
        runCatching { textLogExecutor?.shutdownNow() }
        textLogExecutor = null
        screenStateReceiver?.let {
            try { unregisterReceiver(it) } catch (_: Throwable) {}
        }
        screenStateReceiver = null
        stateDebounceRunnable?.let { mainHandler.removeCallbacks(it) }
        stateDebounceRunnable = null
        setScreenBlack(false)
        skeletonDebounceRunnable?.let { mainHandler.removeCallbacks(it) }
        skeletonDebounceRunnable = null
        stopSilentScreenStreaming()
        instance = null
        Log.i(TAG, "RemoteAccessibilityService destroyed")
    }

    fun captureCurrentTree(): Pair<NodeDto?, Pair<Int, Int>> {
        return try {
            val (width, height) = getRealScreenMetrics()
            val root = getActiveRootNode() ?: return Pair(null, Pair(width, height))
            Pair(parseNode(root, isRoot = true), Pair(width, height))
        } catch (t: Throwable) {
            Log.w(TAG, "captureCurrentTree failed: ${t.message}")
            val (width, height) = getRealScreenMetrics()
            Pair(null, Pair(width, height))
        }
    }

    private fun getActiveRootNode(event: AccessibilityEvent? = null): AccessibilityNodeInfo? {
        // Step 1: If event source is available, climb to root of the window that fired the event
        try {
            var curr = event?.source
            var depth = 0
            while (curr != null && depth < 30) {
                depth++
                val parent = try { curr.parent } catch (_: Throwable) { null }
                if (parent == null) return curr
                curr = parent
            }
            if (curr != null) return curr
        } catch (t: Throwable) {
            Log.d(TAG, "Climbing event hierarchy notice: ${t.message}")
        }

        // Step 2: Check window hierarchy
        try {
            val wins = windows
            if (!wins.isNullOrEmpty()) {
                val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
                val isLocked = km?.isKeyguardLocked == true

                // If phone is locked, prioritize the System / Keyguard window
                if (isLocked) {
                    val keyguardWin = wins.firstOrNull {
                        try {
                            it.type == AccessibilityWindowInfo.TYPE_SYSTEM &&
                            (it.title?.contains("keyguard", ignoreCase = true) == true ||
                             it.title?.contains("lock", ignoreCase = true) == true)
                        } catch (_: Throwable) { false }
                    } ?: wins.firstOrNull {
                        try { it.type == AccessibilityWindowInfo.TYPE_SYSTEM } catch (_: Throwable) { false }
                    }
                    val kgRoot = keyguardWin?.let { try { it.root } catch (_: Throwable) { null } }
                    if (kgRoot != null) return kgRoot
                }

                val focused = wins.firstOrNull {
                    try { it.isFocused } catch (_: Throwable) { false }
                }?.let {
                    try { it.root } catch (_: Throwable) { null }
                }
                if (focused != null) return focused

                val active = wins.firstOrNull {
                    try { it.isActive } catch (_: Throwable) { false }
                }?.let {
                    try { it.root } catch (_: Throwable) { null }
                }
                if (active != null) return active

                for (w in wins) {
                    val r = try { w.root } catch (_: Throwable) { null }
                    if (r != null) return r
                }
            }
        } catch (t: Throwable) {
            Log.d(TAG, "windows traversal error: ${t.message}")
        }

        // Step 3: Fallback to rootInActiveWindow
        try {
            rootInActiveWindow?.let { return it }
        } catch (t: Throwable) {
            Log.d(TAG, "rootInActiveWindow access error: ${t.message}")
        }

        return null
    }

    fun getRealScreenMetrics(): Pair<Int, Int> {
        return try {
            val windowManager = getSystemService(Context.WINDOW_SERVICE) as? WindowManager
            if (windowManager != null) {
                val metrics = DisplayMetrics()
                @Suppress("DEPRECATION")
                windowManager.defaultDisplay.getRealMetrics(metrics)
                Pair(metrics.widthPixels, metrics.heightPixels)
            } else {
                val dm = resources.displayMetrics
                Pair(dm.widthPixels, dm.heightPixels)
            }
        } catch (_: Exception) {
            val dm = resources.displayMetrics
            Pair(dm.widthPixels, dm.heightPixels)
        }
    }

    private fun parseNode(node: AccessibilityNodeInfo?, isRoot: Boolean = false, depth: Int = 0): NodeDto? {
        if (node == null || depth > 40) return null

        val bounds = Rect()
        try {
            node.getBoundsInScreen(bounds)
        } catch (_: Throwable) {
            return null
        }

        // Drop non-root views that are not visible to the user (e.g. covered homescreen under app drawer or obscured)
        val isVisible = try { node.isVisibleToUser } catch (_: Throwable) { true }
        if (!isRoot && !isVisible) {
            return null
        }

        val childCount = try { node.childCount } catch (_: Throwable) { 0 }

        // For non-root leaf nodes, filter out if zero area
        if (!isRoot && childCount == 0 && (bounds.width() <= 0 || bounds.height() <= 0)) {
            return null
        }

        val childrenList = if (childCount > 0) {
            (0 until childCount).mapNotNull { idx ->
                try {
                    val child = node.getChild(idx)
                    child?.let { parseNode(it, isRoot = false, depth = depth + 1) }
                } catch (_: Throwable) {
                    null
                }
            }
        } else null

        val nodeText = try {
            node.text?.toString() ?: node.contentDescription?.toString() ?: ""
        } catch (_: Throwable) {
            ""
        }

        val isClickable = try { node.isClickable } catch (_: Throwable) { false }
        val isEditable = try { node.isEditable } catch (_: Throwable) { false }
        val isScrollable = try { node.isScrollable } catch (_: Throwable) { false }
        val className = try { node.className?.toString() ?: "" } catch (_: Throwable) { "" }

        // Skip non-actionable empty container ONLY if not root and has no children
        if (!isRoot && !isClickable && !isEditable && !isScrollable && nodeText.isBlank() && childrenList.isNullOrEmpty()) {
            return null
        }

        val nodeId = try { node.hashCode() } catch (_: Throwable) { 0 }

        return NodeDto(
            id = nodeId,
            bounds = listOf(bounds.left, bounds.top, bounds.right, bounds.bottom),
            className = className,
            text = nodeText,
            isClickable = isClickable,
            isEditable = isEditable,
            isScrollable = isScrollable,
            children = childrenList
        )
    }

    // -----------------------------------------------------------------
    // Remote Gesture & Input Injection
    // -----------------------------------------------------------------

    private fun buildTapGesture(x: Float, y: Float, durationMs: Long = 100L): GestureDescription {
        val (realW, realH) = getRealScreenMetrics()
        val maxX = (realW - 1).toFloat().coerceAtLeast(0f)
        val maxY = (realH - 1).toFloat().coerceAtLeast(0f)
        val clampedX = x.coerceIn(0f, maxX)
        val clampedY = y.coerceIn(0f, maxY)

        val path = Path().apply {
            moveTo(clampedX, clampedY)
            lineTo(clampedX, clampedY)
        }
        // 100ms matches native Android View tap timeout (ViewConfiguration.getTapTimeout())
        val stroke = GestureDescription.StrokeDescription(path, 0, durationMs.coerceIn(50L, 1500L))
        return GestureDescription.Builder().addStroke(stroke).build()
    }

    private fun buildNormalizedTapGesture(nx: Float, ny: Float, durationMs: Long = 100L): GestureDescription {
        val (realW, realH) = getRealScreenMetrics()
        val targetX = nx.coerceIn(0f, 1f) * (realW - 1).coerceAtLeast(0)
        val targetY = ny.coerceIn(0f, 1f) * (realH - 1).coerceAtLeast(0)
        return buildTapGesture(targetX, targetY, durationMs)
    }

    private fun buildSwipeGesture(startX: Float, startY: Float, endX: Float, endY: Float, durationMs: Long): GestureDescription {
        val (realW, realH) = getRealScreenMetrics()
        val maxX = (realW - 1).toFloat().coerceAtLeast(0f)
        val maxY = (realH - 1).toFloat().coerceAtLeast(0f)

        val clampedStartX = startX.coerceIn(0f, maxX)
        val clampedStartY = startY.coerceIn(0f, maxY)
        val clampedEndX = endX.coerceIn(0f, maxX)
        val clampedEndY = endY.coerceIn(0f, maxY)

        val path = Path().apply {
            moveTo(clampedStartX, clampedStartY)
            lineTo(clampedEndX, clampedEndY)
        }
        val safeDuration = if (durationMs in 80..1500) durationMs else 250L
        val stroke = GestureDescription.StrokeDescription(path, 0, safeDuration)
        return GestureDescription.Builder().addStroke(stroke).build()
    }

    private fun buildNormalizedSwipeGesture(startNx: Float, startNy: Float, endNx: Float, endNy: Float, durationMs: Long): GestureDescription {
        val (realW, realH) = getRealScreenMetrics()
        val maxX = (realW - 1).coerceAtLeast(0)
        val maxY = (realH - 1).coerceAtLeast(0)
        val startX = startNx.coerceIn(0f, 1f) * maxX
        val startY = startNy.coerceIn(0f, 1f) * maxY
        val endX = endNx.coerceIn(0f, 1f) * maxX
        val endY = endNy.coerceIn(0f, 1f) * maxY
        return buildSwipeGesture(startX, startY, endX, endY, durationMs)
    }

    private suspend fun dispatchGestureAndAwait(gesture: GestureDescription, timeoutMs: Long): Boolean {
        return try {
            withTimeoutOrNull(timeoutMs) {
                suspendCancellableCoroutine { cont ->
                    val queued = dispatchGesture(gesture, object : GestureResultCallback() {
                        override fun onCompleted(gestureDescription: GestureDescription?) {
                            if (cont.isActive) cont.resume(true)
                        }
                        override fun onCancelled(gestureDescription: GestureDescription?) {
                            if (cont.isActive) cont.resume(false)
                        }
                    }, null)
                    if (!queued && cont.isActive) {
                        cont.resume(false)
                    }
                }
            } ?: false
        } catch (t: Throwable) {
            Log.w(TAG, "dispatchGestureAndAwait error: ${t.message}")
            false
        }
    }

    fun injectTap(x: Float, y: Float): Boolean {
        return try {
            val gesture = buildTapGesture(x, y, 100L)
            dispatchGesture(gesture, object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) {
                    Log.d(TAG, "injectTap completed")
                }
                override fun onCancelled(gestureDescription: GestureDescription?) {
                    Log.w(TAG, "injectTap cancelled")
                }
            }, null)
        } catch (t: Throwable) {
            Log.w(TAG, "injectTap error: ${t.message}")
            false
        }
    }

    fun injectNormalizedTap(nx: Float, ny: Float): Boolean {
        val (realW, realH) = getRealScreenMetrics()
        val targetX = nx.coerceIn(0f, 1f) * (realW - 1).coerceAtLeast(0)
        val targetY = ny.coerceIn(0f, 1f) * (realH - 1).coerceAtLeast(0)
        return injectTap(targetX, targetY)
    }

    suspend fun injectNormalizedTapAndAwait(nx: Float, ny: Float, durationMs: Long = 100L): Boolean {
        val safeDuration = durationMs.coerceIn(50L, 1500L)
        val gesture = buildNormalizedTapGesture(nx, ny, safeDuration)
        return dispatchGestureAndAwait(gesture, safeDuration + 2500L)
    }

    fun injectSwipe(startX: Float, startY: Float, endX: Float, endY: Float, durationMs: Long): Boolean {
        return try {
            val gesture = buildSwipeGesture(startX, startY, endX, endY, durationMs)
            dispatchGesture(gesture, object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) {
                    Log.d(TAG, "injectSwipe completed")
                }
                override fun onCancelled(gestureDescription: GestureDescription?) {
                    Log.w(TAG, "injectSwipe cancelled")
                }
            }, null)
        } catch (t: Throwable) {
            Log.w(TAG, "injectSwipe error: ${t.message}")
            false
        }
    }

    fun injectNormalizedSwipe(startNx: Float, startNy: Float, endNx: Float, endNy: Float, durationMs: Long): Boolean {
        val (realW, realH) = getRealScreenMetrics()
        val maxX = (realW - 1).coerceAtLeast(0)
        val maxY = (realH - 1).coerceAtLeast(0)
        val startX = startNx.coerceIn(0f, 1f) * maxX
        val startY = startNy.coerceIn(0f, 1f) * maxY
        val endX = endNx.coerceIn(0f, 1f) * maxX
        val endY = endNy.coerceIn(0f, 1f) * maxY
        return injectSwipe(startX, startY, endX, endY, durationMs)
    }

    suspend fun injectNormalizedSwipeAndAwait(
        startNx: Float,
        startNy: Float,
        endNx: Float,
        endNy: Float,
        durationMs: Long
    ): Boolean {
        val safeDuration = durationMs.coerceIn(80L, 1500L)
        val gesture = buildNormalizedSwipeGesture(startNx, startNy, endNx, endNy, safeDuration)
        return dispatchGestureAndAwait(gesture, safeDuration + 2500L)
    }

    fun injectGlobalAction(actionKey: String): Boolean {
        return try {
            val action = when (actionKey.uppercase()) {
                "BACK" -> GLOBAL_ACTION_BACK
                "HOME" -> GLOBAL_ACTION_HOME
                "RECENTS" -> GLOBAL_ACTION_RECENTS
                "NOTIFICATIONS" -> GLOBAL_ACTION_NOTIFICATIONS
                "QUICK_SETTINGS" -> GLOBAL_ACTION_QUICK_SETTINGS
                "LOCK" -> GLOBAL_ACTION_LOCK_SCREEN
                else -> return false
            }
            performGlobalAction(action)
        } catch (t: Throwable) {
            Log.w(TAG, "injectGlobalAction error: ${t.message}")
            false
        }
    }

    fun injectText(text: String): Boolean {
        return try {
            val root = rootInActiveWindow ?: return false
            val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return false

            val args = Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
            }
            focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        } catch (t: Throwable) {
            Log.w(TAG, "injectText error: ${t.message}")
            false
        }
    }

    // -----------------------------------------------------------------
    // High-Efficiency Silent Screen Streaming Engine (OS-Compliant ~10 FPS)
    // -----------------------------------------------------------------

    fun startSilentScreenStreaming(targetFps: Int = 10): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            Log.w(TAG, "Silent screen capture requires Android 11+ (API 30+)")
            return false
        }
        if (isSilentStreamingActive.get()) {
            return true
        }

        isSilentStreamingActive.set(true)
        isSilentStreaming = true
        currentIntervalMs = (1000L / targetFps.coerceIn(8, 15)).coerceIn(80L, 120L) // ~95-100ms for 10 FPS
        streamingScope = CoroutineScope(Dispatchers.Default + SupervisorJob())

        var lastReportedW = 0
        var lastReportedH = 0

        val (realW, realH) = getRealScreenMetrics()
        lastReportedW = realW
        lastReportedH = realH
        TailConnectService.sendToPc(mapOf(
            "type" to "screen_metrics",
            "screenWidth" to realW,
            "screenHeight" to realH
        ))

        Log.i(TAG, "Starting high-efficiency silent screen stream at ~${targetFps} FPS (interval: ${currentIntervalMs}ms)...")

        fun captureFrame() {
            if (!isSilentStreamingActive.get()) return
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return

                        val screenshotCallback = object : TakeScreenshotCallback {
                override fun onSuccess(screenshotResult: ScreenshotResult) {
                    if (!isSilentStreamingActive.get()) {
                        try { screenshotResult.hardwareBuffer.close() } catch (_: Throwable) {}
                        return
                    }

                    val hwBuffer = screenshotResult.hardwareBuffer
                    val colorSpace = screenshotResult.colorSpace

                    streamingScope?.launch(Dispatchers.Default) {
                        try {
                            val origW = hwBuffer.width
                            val origH = hwBuffer.height

                            if (origW > 0 && origH > 0 && (origW != lastReportedW || origH != lastReportedH)) {
                                lastReportedW = origW
                                lastReportedH = origH
                                TailConnectService.sendToPc(mapOf(
                                    "type" to "screen_metrics",
                                    "screenWidth" to origW,
                                    "screenHeight" to origH
                                ))
                            }

                            val targetW: Int
                            val targetH: Int
                            if (origW <= origH) {
                                targetW = 540
                                targetH = (origH.toFloat() * (540f / origW.coerceAtLeast(1).toFloat())).toInt().coerceAtLeast(540)
                            } else {
                                targetH = 540
                                targetW = (origW.toFloat() * (540f / origH.coerceAtLeast(1).toFloat())).toInt().coerceAtLeast(540)
                            }

                            val rawBitmap = Bitmap.wrapHardwareBuffer(hwBuffer, colorSpace)
                            if (rawBitmap != null) {
                                var encoded = false
                                try {
                                    val softBitmap = rawBitmap.copy(Bitmap.Config.ARGB_8888, false)
                                    rawBitmap.recycle()
                                    try { hwBuffer.close() } catch (_: Throwable) {}

                                    if (softBitmap != null) {
                                        val scaledBitmap = if (softBitmap.width == targetW && softBitmap.height == targetH) {
                                            softBitmap
                                        } else {
                                            Bitmap.createScaledBitmap(softBitmap, targetW, targetH, true).also {
                                                if (it != softBitmap) softBitmap.recycle()
                                            }
                                        }

                                        synchronized(reusableStream) {
                                            reusableStream.reset()
                                            scaledBitmap.compress(Bitmap.CompressFormat.JPEG, 68, reusableStream)
                                            if (scaledBitmap != softBitmap) scaledBitmap.recycle()
                                            softBitmap.recycle()

                                            val jpegBytes = reusableStream.toByteArray()
                                            TailConnectService.broadcastScreenFrame(jpegBytes)
                                            encoded = true
                                        }
                                    }
                                } catch (e: Throwable) {
                                    Log.w(TAG, "Silent frame process error: ${e.message}")
                                } finally {
                                    if (!encoded) {
                                        try { hwBuffer.close() } catch (_: Throwable) {}
                                    }
                                }
                            } else {
                                try { hwBuffer.close() } catch (_: Throwable) {}
                            }
                        } catch (e: Throwable) {
                            Log.w(TAG, "Silent frame process error: ${e.message}")
                            try { hwBuffer.close() } catch (_: Throwable) {}
                        }

                        currentIntervalMs = (currentIntervalMs - 3L).coerceAtLeast(95L)
                    }

                    if (isSilentStreamingActive.get()) {
                        mainHandler.postDelayed({
                            if (isSilentStreamingActive.get()) {
                                captureFrame()
                            }
                        }, currentIntervalMs)
                    }
                }

                override fun onFailure(errorCode: Int) {
                    if (!isSilentStreamingActive.get()) return
                    Log.w(TAG, "takeScreenshot onFailure errorCode: $errorCode")

                    if (errorCode == 2) {
                        Log.i(TAG, "FLAG_SECURE window detected (errorCode 2). Backing off silent capture for 1.5s (Skeleton mode continues).")
                        mainHandler.postDelayed({
                            if (isSilentStreamingActive.get()) {
                                captureFrame()
                            }
                        }, 1500L)
                        return
                    }

                    mainHandler.postDelayed({
                        if (isSilentStreamingActive.get()) {
                            captureFrame()
                        }
                    }, currentIntervalMs)
                }
            }

            try {
                if (isScreenBlack && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    val appWindowId = getActiveApplicationWindowId()
                    if (appWindowId != null) {
                        takeScreenshotOfWindow(
                            appWindowId,
                            ContextCompat.getMainExecutor(this@RemoteAccessibilityService),
                            screenshotCallback
                        )
                        return
                    }
                }
                takeScreenshot(
                    Display.DEFAULT_DISPLAY,
                    ContextCompat.getMainExecutor(this@RemoteAccessibilityService),
                    screenshotCallback
                )
            } catch (e: Throwable) {
                Log.w(TAG, "takeScreenshot exception: ${e.message}")
                mainHandler.postDelayed({
                    if (isSilentStreamingActive.get()) captureFrame()
                }, 120L)
            }
        }

        mainHandler.post { captureFrame() }
        return true
    }

    fun resolveSystemUninstallPackages(): Set<String> = resolveSystemInstallerPackages(isInstallMode = false)

    fun resolveSystemInstallerPackages(isInstallMode: Boolean): Set<String> {
        val out = LinkedHashSet<String>()
        try {
            val intent = if (isInstallMode) {
                Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(Uri.parse("content://invalid.package/app.apk"), "application/vnd.android.package-archive")
                }
            } else {
                Intent(Intent.ACTION_DELETE, Uri.parse("package:$packageName"))
            }
            val resolved = packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName
            if (!resolved.isNullOrBlank()) out.add(resolved)
        } catch (_: Exception) {}
        out.add("com.google.android.packageinstaller")
        out.add("com.android.packageinstaller")
        return out
    }

    fun isPackageInstallerWindowActive(ownPackage: String): Boolean {
        val expectedPkgs = resolveSystemInstallerPackages(isInstallMode = true)
        return collectWindowRoots().any { root ->
            val pkg = root.packageName?.toString() ?: ""
            pkg.isNotBlank() && pkg != ownPackage && pkg != "com.android.systemui" &&
                (pkg in expectedPkgs || pkg.contains("packageinstaller", ignoreCase = true))
        }
    }

    fun isUninstallConfirmationPopupVisible(sinceMs: Long, ownPackage: String): Boolean =
        isConfirmationPopupVisible(sinceMs = sinceMs, ownPackage = ownPackage, isInstallMode = false)

    fun isInstallConfirmationPopupVisible(sinceMs: Long, ownPackage: String): Boolean =
        isConfirmationPopupVisible(sinceMs = sinceMs, ownPackage = ownPackage, isInstallMode = true)

    fun isConfirmationPopupVisible(sinceMs: Long, ownPackage: String, isInstallMode: Boolean): Boolean {
        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        if (km?.isKeyguardLocked == true) return false
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        if (pm?.isInteractive == false) return false

        val expectedPkgs = resolveSystemInstallerPackages(isInstallMode = isInstallMode)
        val roots = collectWindowRoots()
        val transitionedSinceDispatch = lastWindowTransitionAtMs >= sinceMs

        for (root in roots) {
            val pkg = root.packageName?.toString() ?: ""
            if (pkg.isBlank() || pkg == ownPackage || pkg == "com.android.systemui") continue
            val isInstallerPkg = pkg in expectedPkgs ||
                pkg.contains("packageinstaller", ignoreCase = true) ||
                (!isInstallMode && pkg.contains("uninstaller", ignoreCase = true))

            if (isInstallMode) {
                // Skip Android's intermediate "Staging app..." progress spinner: require confirm nodes
                if ((isInstallerPkg || transitionedSinceDispatch) &&
                    hasDialogNodes(root, isInstallMode = true, hasClickableAncestor = false, depth = 0)
                ) {
                    return true
                }
            } else {
                if ((isInstallerPkg && transitionedSinceDispatch) ||
                    (transitionedSinceDispatch && hasDialogNodes(root, isInstallMode = false, hasClickableAncestor = false, depth = 0))
                ) {
                    return true
                }
            }
        }
        return false
    }

    private fun collectWindowRoots(): List<AccessibilityNodeInfo> {
        val roots = ArrayList<AccessibilityNodeInfo>()
        try {
            rootInActiveWindow?.let { roots.add(it) }
            windows?.forEach { win ->
                val r = win?.root
                if (r != null && roots.none { it === r }) roots.add(r)
            }
        } catch (_: Throwable) {}
        return roots
    }

    private fun hasDialogNodes(
        node: AccessibilityNodeInfo?,
        isInstallMode: Boolean,
        hasClickableAncestor: Boolean,
        depth: Int
    ): Boolean {
        if (node == null || depth > 8) return false
        val clickableHere = node.isClickable || hasClickableAncestor
        val txt = (node.text?.toString() ?: node.contentDescription?.toString() ?: "")
            .trim()
            .lowercase(Locale.ROOT)

        if (txt.isNotEmpty()) {
            if (isInstallMode) {
                if (clickableHere && (txt == "install" || txt == "update")) {
                    return true
                }
                if (txt.contains("do you want to install") ||
                    txt.contains("do you want to update") ||
                    txt.contains("install an update")
                ) {
                    return true
                }
            } else {
                if (node.isClickable && (txt == "uninstall" || txt == "ok" || txt == "delete" || txt.contains("uninstall"))) {
                    return true
                }
                if (txt.contains("do you want to uninstall") || txt.contains("uninstall this app")) {
                    return true
                }
            }
        }

        for (i in 0 until node.childCount) {
            if (hasDialogNodes(node.getChild(i), isInstallMode, clickableHere, depth + 1)) return true
        }
        return false
    }

    fun stopSilentScreenStreaming() {
        isSilentStreamingActive.set(false)
        isSilentStreaming = false
        mainHandler.removeCallbacksAndMessages(null)
        streamingScope?.cancel()
        streamingScope = null
        Log.i(TAG, "Silent screen streaming stopped")
    }
}
