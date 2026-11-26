package com.integrate.app

import android.app.AlarmManager
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.net.wifi.WifiManager
import android.provider.Telephony
import android.util.Log
import androidx.core.app.NotificationCompat
import com.google.gson.Gson
import com.google.gson.JsonObject
import io.ktor.server.application.*
import io.ktor.server.cio.*
import io.ktor.server.engine.*
import io.ktor.server.plugins.cors.routing.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import io.ktor.server.websocket.*
import io.ktor.websocket.*
import kotlinx.coroutines.*
import android.Manifest
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import androidx.core.content.ContextCompat
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import android.media.MediaPlayer
import java.util.concurrent.ConcurrentHashMap
import java.time.Duration
import java.util.concurrent.atomic.AtomicBoolean

interface PcRemoteEventListener {
    fun onTaskbarApps(appsJson: String)
    fun onPcScreenFrame(base64Jpeg: String)
    fun onPcScreenBinaryFrame(jpegBytes: ByteArray)
    fun onPcMessage(type: String, json: JsonObject)
}

class TailConnectService : Service() {

    companion object {
        private const val TAG = "TailConnectService"
        private const val CHANNEL_ID = "testcnnct_service_channel"
        private const val NOTIFICATION_ID = 7771
        private const val PORT = 2019
        const val ACTION_WATCHDOG_TICK = "com.integrate.app.WATCHDOG_TICK"
        private const val WATCHDOG_INTERVAL_MS = 60000L // 60 seconds

        var instance: TailConnectService? = null
            private set

        private var activeWsSession: DefaultWebSocketServerSession? = null
        private var pcRemoteListener: PcRemoteEventListener? = null
        private var currentMode: String = "idle" // "idle", "skeleton", "video", "silent", "camera"
        private var isSessionActive: Boolean = false
        private var isStreamPaused: Boolean = true
        private val isSendingVideoFrame = AtomicBoolean(false)
        private val isSendingMicAudio = AtomicBoolean(false)
        private val gson = Gson()

        @Volatile private var lastSentSmsHash: String = ""
        @Volatile private var lastSentSmsTime: Long = 0L

        fun setPcRemoteListener(listener: PcRemoteEventListener?) {
            pcRemoteListener = listener
        }

        fun isPcConnected(): Boolean = activeWsSession != null || PcRemoteClient.isConnected() || AnoWebRtcManager.isConnected()

        fun sendToPc(payload: Map<String, Any>) {
            val jsonStr = gson.toJson(payload)
            if (AnoWebRtcManager.isConnected()) {
                AnoWebRtcManager.sendControl(jsonStr)
                return
            }
            if (PcRemoteClient.isConnected()) {
                PcRemoteClient.sendRaw(jsonStr)
                return
            }
            val session = activeWsSession ?: return
            CoroutineScope(Dispatchers.IO).launch {
                try {
                    session.send(Frame.Text(jsonStr))
                } catch (e: Exception) {
                    Log.w(TAG, "Failed to send to PC: ${e.message}")
                }
            }
        }

        fun notifyActionResult(action: String, success: Boolean, target: String, error: String? = null) {
            val payload = mutableMapOf<String, Any>(
                "type" to "action_result",
                "action" to action,
                "success" to success,
                "target" to target,
                "timestamp" to System.currentTimeMillis()
            )
            if (error != null) {
                payload["error"] = error
            }
            sendToPc(payload)
        }

        fun isSkeletonModeActive(): Boolean = (isSessionActive || PcRemoteClient.isConnected() || AnoWebRtcManager.isConnected()) && !isStreamPaused && currentMode == "skeleton"

        fun broadcastSkeletonTree(tree: NodeDto, width: Int, height: Int) {
            val map = mapOf(
                "type" to "skeleton_tree",
                "tree" to tree,
                "screenWidth" to width,
                "screenHeight" to height
            )
            val jsonStr = gson.toJson(map)
            if (AnoWebRtcManager.isConnected()) {
                AnoWebRtcManager.sendControl(jsonStr)
                return
            }
            if (PcRemoteClient.isConnected()) {
                PcRemoteClient.sendRaw(jsonStr)
                return
            }

            val session = activeWsSession ?: return
            CoroutineScope(Dispatchers.IO).launch {
                try {
                    session.send(Frame.Text(jsonStr))
                } catch (e: Exception) {
                    Log.w(TAG, "Failed to send skeleton tree: ${e.message}")
                }
            }
        }

        fun sendScreenMetrics() {
            val service = RemoteAccessibilityService.instance
            val metrics = service?.getRealScreenMetrics() ?: run {
                val dm = android.content.res.Resources.getSystem().displayMetrics
                Pair(dm.widthPixels, dm.heightPixels)
            }
            sendToPc(mapOf(
                "type" to "screen_metrics",
                "screenWidth" to metrics.first,
                "screenHeight" to metrics.second
            ))
        }

        fun broadcastVideoFrame(bytes: ByteArray) {
            if (isStreamPaused) return

            // Stream binary frame over WebRTC / WebSocket Tunnel
            if (AnoWebRtcManager.isConnected()) {
                AnoWebRtcManager.sendBinary(bytes)
            }

            val session = activeWsSession ?: return
            // Drop frame if previous frame is still in flight over the local network
            if (!isSendingVideoFrame.compareAndSet(false, true)) {
                return
            }

            CoroutineScope(Dispatchers.IO).launch {
                try {
                    session.send(Frame.Binary(true, bytes))
                } catch (e: Exception) {
                    // Skip frame if network error
                } finally {
                    isSendingVideoFrame.set(false)
                }
            }
        }

        fun handleRemoteControlMessage(rawText: String) {
            instance?.let { s ->
                s.serviceScope.launch(Dispatchers.IO) {
                    s.handleIncomingMessage(rawText, activeWsSession)
                }
            }
        }

        fun pushSmsAlert(sender: String, body: String) {
            val map = mapOf(
                "type" to "incoming_sms",
                "sender" to sender,
                "body" to body,
                "timestamp" to System.currentTimeMillis()
            )
            val jsonStr = gson.toJson(map)
            if (AnoWebRtcManager.isConnected()) {
                AnoWebRtcManager.sendControl(jsonStr)
                return
            }
            if (PcRemoteClient.isConnected()) {
                PcRemoteClient.sendRaw(jsonStr)
                return
            }
            val session = activeWsSession ?: return
            CoroutineScope(Dispatchers.IO).launch {
                try {
                    session.send(Frame.Text(jsonStr))
                } catch (e: Exception) {
                    Log.w(TAG, "Failed to push SMS alert: ${e.message}")
                }
            }
        }

        fun onScreenCaptureGranted(resultCode: Int, data: Intent) {
            sendToPc(mapOf(
                "type" to "screen_capture_status",
                "status" to "granted"
            ))
        }

        fun onScreenCaptureDenied() {
            sendToPc(mapOf(
                "type" to "screen_capture_status",
                "status" to "denied"
            ))
        }
    }

    private val serviceScope = CoroutineScope(Dispatchers.Default + SupervisorJob())

    data class ActivePhoneFileUpload(
        val uploadId: String,
        val file: File,
        val outputStream: FileOutputStream,
        val totalSize: Long,
        var writtenBytes: Long = 0L
    )
    private val activePhoneFileUploads = ConcurrentHashMap<String, ActivePhoneFileUpload>()
    private val cancelledPhoneDownloads = ConcurrentHashMap.newKeySet<String>()
    private var phoneAudioPlayer: MediaPlayer? = null
    @Volatile private var macroJob: Job? = null
    @Volatile private var activeMacroRunId: String? = null

    private var serverEngine: ApplicationEngine? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var sentinelWakeLock: PowerManager.WakeLock? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    fun acquireSentinelLocks() {
        try {
            if (sentinelWakeLock == null) {
                val powerManager = getSystemService(Context.POWER_SERVICE) as? PowerManager
                sentinelWakeLock = powerManager?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Testcnnct::SentinelWakeLock")?.apply {
                    setReferenceCounted(false)
                }
            }
            // Acquire with 12-second timeout to allow discovery handshake while guaranteeing deep sleep
            sentinelWakeLock?.acquire(12000L)
            Log.d(TAG, "🛡️ Acquired Transient Sentinel WakeLock (12s) for background discovery")
        } catch (e: Exception) {
            Log.w(TAG, "Notice acquiring sentinel wake lock: ${e.message}")
        }

        try {
            if (multicastLock == null) {
                val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                multicastLock = wifiManager?.createMulticastLock("Testcnnct::LanMulticastLock")?.apply {
                    setReferenceCounted(false)
                }
            }
            if (multicastLock?.isHeld != true) {
                multicastLock?.acquire()
                Log.d(TAG, "📡 Acquired Wi-Fi MulticastLock for LAN UDP reception")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Notice acquiring multicast lock: ${e.message}")
        }
    }

    fun releaseSentinelLocks() {
        try {
            if (sentinelWakeLock?.isHeld == true) {
                sentinelWakeLock?.release()
                Log.d(TAG, "Released Sentinel WakeLock")
            }
        } catch (_: Exception) {}
        try {
            if (multicastLock?.isHeld == true) {
                multicastLock?.release()
                Log.d(TAG, "Released Wi-Fi MulticastLock")
            }
        } catch (_: Exception) {}
        try {
            if (wifiLock?.isHeld == true) {
                wifiLock?.release()
                Log.d(TAG, "Released Wi-Fi Lock")
            }
        } catch (_: Exception) {}
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        acquireSentinelLocks()
        try {
            val isPaired = PcRemoteClient.isPaired(this)
            val initialStatus = if (isPaired) "🌙 Standby (Waiting for PC)" else "Integ®ate-RP Ready (Not Paired)"
            val notification = createNotification(initialStatus)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Notice on startForeground: ${e.message}")
        }
        startKtorServer()
        startTelemetryTicker()

        // Launch ultra-low-power passive background sentinel if paired
        PcRemoteClient.startBackgroundSentinel(this)

        // Bind Camera state & error events to PC controller broadcast
        CameraStreamManager.onCameraStateChanged = { isStreaming, isFront ->
            sendToPc(mapOf(
                "type" to "camera_info",
                "facing" to if (isFront) "front" else "back",
                "streaming" to isStreaming
            ))
        }
        CameraStreamManager.onCameraError = { err ->
            sendToPc(mapOf(
                "type" to "stream_error",
                "message" to err
            ))
        }

        // Bind Emergency Siren state changes to PC dashboard
        DeviceRingerManager.onRingStateChanged = { ringing ->
            sendToPc(mapOf(
                "type" to "ring_status",
                "isRinging" to ringing
            ))
        }

        // Preload Camera metadata in background for instant <200ms lens switching
        serviceScope.launch(Dispatchers.IO) {
            CameraStreamManager.preloadMetadata(this@TailConnectService)
        }

        Log.i(TAG, "TailConnectService initialized with Passive Sentinel.")
    }

    private fun updateForegroundServiceType(withCamera: Boolean = false, withMic: Boolean = false) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                if (withCamera && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                        type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
                    }
                }
                if (withMic && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                    }
                }
                val status = when {
                    withCamera && withMic -> "Live Camera & Audio Active"
                    withCamera -> "Live Camera Active"
                    withMic -> "Microphone Active"
                    else -> "Listening on Tailscale port $PORT"
                }
                startForeground(NOTIFICATION_ID, createNotification(status), type)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to update foreground service type: ${e.message}")
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        acquireSentinelLocks()
        scheduleWatchdogAlarm()
        if (intent?.action == ACTION_WATCHDOG_TICK) {
            Log.d(TAG, "⏰ Hardware Watchdog tick fired. Verifying connectivity...")
            if (!AnoWebRtcManager.isConnected() && PcRemoteClient.isPaired(this)) {
                PcRemoteClient.connect(this)
            }
            return START_STICKY
        }
        if (!AnoWebRtcManager.isConnected() && PcRemoteClient.isPaired(this)) {
            PcRemoteClient.startBackgroundSentinel(this)
        }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        Log.i(TAG, "Task swiped from Recents. Maintaining TailConnectService sentinel active.")
        acquireSentinelLocks()
        scheduleWatchdogAlarm()
        if (!AnoWebRtcManager.isConnected() && PcRemoteClient.isPaired(this)) {
            PcRemoteClient.startBackgroundSentinel(this)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        super.onDestroy()
        instance = null
        cancelWatchdogAlarm()
        CameraStreamManager.onCameraStateChanged = null
        CameraStreamManager.onCameraError = null
        CameraStreamManager.stopCamera()
        DeviceRingerManager.onRingStateChanged = null
        DeviceRingerManager.stopRinging(this)
        PcRemoteClient.notifyAppClosing()
        try {
            phoneAudioPlayer?.stop()
            phoneAudioPlayer?.release()
            phoneAudioPlayer = null
        } catch (_: Exception) {}
        macroJob?.cancel()
        serviceScope.cancel()
        serverEngine?.stop(1000, 2000)
        releaseActiveWakeLock()
        releaseSentinelLocks()
        Log.i(TAG, "TailConnectService destroyed.")
    }

    private fun scheduleWatchdogAlarm() {
        try {
            val alarmManager = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val intent = Intent(this, TailConnectService::class.java).apply {
                action = ACTION_WATCHDOG_TICK
            }
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pendingIntent = PendingIntent.getService(this, 1001, intent, flags)
            val triggerAt = System.currentTimeMillis() + WATCHDOG_INTERVAL_MS
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pendingIntent)
            } else {
                alarmManager.setExact(AlarmManager.RTC_WAKEUP, triggerAt, pendingIntent)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Watchdog alarm schedule notice: ${e.message}")
        }
    }

    private fun cancelWatchdogAlarm() {
        try {
            val alarmManager = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val intent = Intent(this, TailConnectService::class.java).apply {
                action = ACTION_WATCHDOG_TICK
            }
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pendingIntent = PendingIntent.getService(this, 1001, intent, flags)
            alarmManager.cancel(pendingIntent)
        } catch (_: Exception) {}
    }

    fun acquireActiveWakeLock(timeoutMs: Long = 10 * 60 * 1000L) {
        try {
            if (wakeLock == null) {
                val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Testcnnct::ActiveStreamWakeLock").apply {
                    setReferenceCounted(false)
                }
            }
            wakeLock?.let {
                if (!it.isHeld) {
                    it.acquire(timeoutMs)
                    Log.d(TAG, "Acquired active CPU WakeLock for ${timeoutMs}ms")
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Notice acquiring wake lock: ${e.message}")
        }
    }

    fun releaseActiveWakeLock() {
        try {
            wakeLock?.let {
                if (it.isHeld) {
                    it.release()
                    Log.d(TAG, "Released active CPU WakeLock (standby)")
                }
            }
        } catch (_: Exception) {}
    }

    @Suppress("DEPRECATION")
    private fun wakeDeviceScreen(
        attemptDismissKeyguard: Boolean = false,
        session: DefaultWebSocketServerSession? = activeWsSession
    ) {
        var shouldLaunchWakeActivity = attemptDismissKeyguard
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            if (pm != null) {
                if (!pm.isInteractive || km?.isKeyguardLocked == true) {
                    shouldLaunchWakeActivity = true
                }
                val screenWakeLock = pm.newWakeLock(
                    PowerManager.SCREEN_BRIGHT_WAKE_LOCK or
                        PowerManager.ACQUIRE_CAUSES_WAKEUP or
                        PowerManager.ON_AFTER_RELEASE,
                    "IntegrateRP::RemoteScreenWakeLock"
                )
                screenWakeLock.setReferenceCounted(false)
                screenWakeLock.acquire(5000L)
                Log.i(TAG, "Screen wake lock acquired (interactive=${pm.isInteractive}, unlock=$attemptDismissKeyguard)")
            } else {
                shouldLaunchWakeActivity = true
            }
        } catch (e: Exception) {
            shouldLaunchWakeActivity = true
            Log.w(TAG, "Notice acquiring screen wake lock: ${e.message}")
        }

        if (shouldLaunchWakeActivity) {
            val wakeAction = if (attemptDismissKeyguard) "wake_and_unlock" else "wake_screen"
            try {
                ActionDispatcherActivity.dispatch(this@TailConnectService, wakeAction, "wake")
            } catch (e: Exception) {
                Log.w(TAG, "Notice dispatching wake activity: ${e.message}")
            }
        }

        serviceScope.launch(Dispatchers.Main) {
            delay(400L)
            RemoteAccessibilityService.instance?.checkAndDispatchDeviceState(force = true)
            pushTelemetry(session)
        }
    }

    fun updateForegroundNotification(customStatus: String? = null) {
        try {
            val manager = getSystemService(NotificationManager::class.java) ?: return
            val status = customStatus ?: when {
                AnoWebRtcManager.isConnected() -> "🟢 Connected to ${PcRemoteClient.getPcName(this).ifBlank { "Windows PC" }}"
                PcRemoteClient.getPin(this).length == 6 -> "🌙 Standby (Waiting for PC)"
                else -> "Testcnnct Service Active"
            }
            manager.notify(NOTIFICATION_ID, createNotification(status))
        } catch (e: Exception) {
            Log.w(TAG, "Notice updating notification: ${e.message}")
        }
    }

    private fun createNotification(statusText: String): Notification {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Testcnnct Service",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Maintains connection to paired PC over WebRTC & Cloudflare Tunnel"
        }
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(channel)

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Testcnnct Hub Active")
            .setContentText(statusText)
            .setSmallIcon(R.drawable.ic_notification_testcnnct)
            .setOngoing(true)
            .build()
    }

    // -------------------------------------------------------------
    // Response Sender & Telemetry 5-Minute Background Ticker
    // -------------------------------------------------------------
    private fun sendResponse(payload: Map<String, Any>, session: DefaultWebSocketServerSession? = activeWsSession) {
        val jsonStr = gson.toJson(payload)
        if (AnoWebRtcManager.isConnected()) {
            AnoWebRtcManager.sendControl(jsonStr)
            return
        }
        if (PcRemoteClient.isConnected()) {
            PcRemoteClient.sendRaw(jsonStr)
            return
        }
        val ws = session ?: activeWsSession
        if (ws != null) {
            serviceScope.launch(Dispatchers.IO) {
                try {
                    ws.send(Frame.Text(jsonStr))
                } catch (_: Exception) {}
            }
        }
    }

    private fun startTelemetryTicker() {
        serviceScope.launch {
            while (isActive) {
                if (isPcConnected()) {
                    pushTelemetry()
                }
                // Delay 5 minutes
                delay(5 * 60 * 1000L)
            }
        }
    }

    fun pushTelemetry(session: DefaultWebSocketServerSession? = activeWsSession) {
        val telemetry = TelemetryManager.collect(this@TailConnectService)
        val stateSnapshot = RemoteAccessibilityService.getDeviceStateSnapshot(this@TailConnectService)
        val payload = mapOf(
            "type" to "telemetry",
            "data" to telemetry,
            "accessibility" to (RemoteAccessibilityService.instance != null),
            "screenBlack" to RemoteAccessibilityService.isScreenBlack,
            "isLocked" to (stateSnapshot["isLocked"] ?: false),
            "isScreenOn" to (stateSnapshot["isScreenOn"] ?: true),
            "activeApp" to (stateSnapshot["activeApp"] ?: "Home Screen"),
            "activePackage" to (stateSnapshot["activePackage"] ?: ""),
            "timestamp" to System.currentTimeMillis()
        )
        sendResponse(payload, session)
    }

    fun pushSavedMacros(session: DefaultWebSocketServerSession? = activeWsSession) {
        val macros = MacroStoreManager.loadMacros(this@TailConnectService)
        sendResponse(mapOf(
            "type" to "macro_list",
            "macros" to macros
        ), session)
    }

    private fun emitMacroStatus(
        state: String,
        macroId: String,
        name: String,
        currentStep: Int = 0,
        totalSteps: Int = 0,
        currentLoop: Int = 1,
        totalLoops: Int = 1,
        message: String? = null,
        session: DefaultWebSocketServerSession? = activeWsSession
    ) {
        val payload = mutableMapOf<String, Any>(
            "type" to "macro_status",
            "state" to state,
            "macroId" to macroId,
            "name" to name,
            "currentStep" to currentStep,
            "totalSteps" to totalSteps,
            "currentLoop" to currentLoop,
            "totalLoops" to totalLoops
        )
        if (!message.isNullOrBlank()) payload["message"] = message
        sendResponse(payload, session)
    }

    private fun startMacroRunner(
        macro: SavedMacro,
        repeat: Int,
        speed: Float,
        session: DefaultWebSocketServerSession?
    ) {
        if (RemoteAccessibilityService.instance == null) {
            emitMacroStatus(
                state = "error",
                macroId = macro.id,
                name = macro.name,
                totalSteps = macro.steps.size,
                message = "Accessibility Service is not enabled on the phone",
                session = session
            )
            return
        }

        macroJob?.cancel()
        val runId = "run_${System.currentTimeMillis()}"
        activeMacroRunId = runId
        val safeSpeed = speed.coerceIn(0.25f, 4.0f)
        val totalLoops = if (repeat <= 0) -1 else repeat.coerceIn(1, 999)
        val steps = macro.steps

        acquireActiveWakeLock(15000L)
        macroJob = serviceScope.launch(Dispatchers.Default) {
            try {
                var loop = 1
                while (isActive && (totalLoops == -1 || loop <= totalLoops)) {
                    for ((index, step) in steps.withIndex()) {
                        if (!isActive) break
                        val stepDelay = (step.delayBeforeMs.coerceIn(50L, 30000L) / safeSpeed).toLong().coerceAtLeast(40L)
                        delay(stepDelay)
                        if (!isActive) break

                        emitMacroStatus(
                            state = "running",
                            macroId = macro.id,
                            name = macro.name,
                            currentStep = index + 1,
                            totalSteps = steps.size,
                            currentLoop = loop,
                            totalLoops = totalLoops,
                            session = session
                        )

                        val acc = RemoteAccessibilityService.instance
                        if (acc == null) {
                            emitMacroStatus(
                                state = "error",
                                macroId = macro.id,
                                name = macro.name,
                                currentStep = index + 1,
                                totalSteps = steps.size,
                                currentLoop = loop,
                                totalLoops = totalLoops,
                                message = "Accessibility Service lost during playback",
                                session = session
                            )
                            return@launch
                        }

                        when (step.type.lowercase()) {
                            "tap" -> acc.injectNormalizedTapAndAwait(
                                step.nx ?: 0.5f,
                                step.ny ?: 0.5f,
                                (step.durationMs.coerceIn(50L, 1500L) / safeSpeed).toLong().coerceAtLeast(50L)
                            )
                            "swipe" -> acc.injectNormalizedSwipeAndAwait(
                                step.startNx ?: 0.5f,
                                step.startNy ?: 0.7f,
                                step.endNx ?: 0.5f,
                                step.endNy ?: 0.3f,
                                (step.durationMs.coerceIn(80L, 1500L) / safeSpeed).toLong().coerceAtLeast(80L)
                            )
                            "key" -> {
                                val keyVal = step.key ?: "BACK"
                                if (keyVal.equals("WAKE", ignoreCase = true)) {
                                    wakeDeviceScreen(attemptDismissKeyguard = false, session = session)
                                } else {
                                    acc.injectGlobalAction(keyVal)
                                }
                            }
                            "text" -> {
                                val textVal = step.text ?: ""
                                if (textVal.isNotEmpty()) acc.injectText(textVal)
                            }
                        }
                    }
                    loop++
                }
                if (isActive && activeMacroRunId == runId) {
                    emitMacroStatus(
                        state = "completed",
                        macroId = macro.id,
                        name = macro.name,
                        currentStep = steps.size,
                        totalSteps = steps.size,
                        currentLoop = (if (totalLoops > 0) totalLoops else loop - 1).coerceAtLeast(1),
                        totalLoops = totalLoops,
                        session = session
                    )
                }
            } catch (_: CancellationException) {
                withContext(NonCancellable) {
                    if (activeMacroRunId == runId) {
                        emitMacroStatus(
                            state = "stopped",
                            macroId = macro.id,
                            name = macro.name,
                            totalSteps = steps.size,
                            totalLoops = totalLoops,
                            session = session
                        )
                    }
                }
            } catch (e: Exception) {
                emitMacroStatus(
                    state = "error",
                    macroId = macro.id,
                    name = macro.name,
                    totalSteps = steps.size,
                    message = e.message ?: "Macro execution failed",
                    session = session
                )
            }
        }
    }

    // -------------------------------------------------------------
    // Ktor CIO Server Engine (Port 2019)
    // -------------------------------------------------------------
    private fun startKtorServer() {
        serviceScope.launch(Dispatchers.IO) {
            try {
                serverEngine = embeddedServer(CIO, port = PORT, host = "0.0.0.0") {
                    install(WebSockets) {
                        pingPeriod = null
                        timeout = Duration.ofDays(365)
                        maxFrameSize = Long.MAX_VALUE
                        masking = false
                    }
                    install(CORS) {
                        anyHost()
                        allowHeader("*")
                        allowMethod(io.ktor.http.HttpMethod.Options)
                        allowMethod(io.ktor.http.HttpMethod.Get)
                        allowMethod(io.ktor.http.HttpMethod.Post)
                    }
                    routing {
                        get("/ping") {
                            call.respondText(gson.toJson(mapOf(
                                "status" to "ok",
                                "pin" to PcRemoteClient.getPin(this@TailConnectService),
                                "connected" to isPcConnected()
                            )), io.ktor.http.ContentType.Application.Json)
                        }

                        get("/api/wake") {
                            acquireActiveWakeLock(15000L)
                            serviceScope.launch(Dispatchers.IO) {
                                PcRemoteClient.connect(this@TailConnectService)
                            }
                            call.respondText(gson.toJson(mapOf(
                                "status" to "waking",
                                "pin" to PcRemoteClient.getPin(this@TailConnectService)
                            )), io.ktor.http.ContentType.Application.Json)
                        }

                        get("/api/health") {
                            call.respondText("OK: Testcnnct Daemon Listening")
                        }

                        get("/api/telemetry") {
                            val data = TelemetryManager.collect(this@TailConnectService)
                            call.respondText(gson.toJson(data), io.ktor.http.ContentType.Application.Json)
                        }

                        // Chunked file downloading with automatic HTTP Range (206) support
                        get("/api/files/download") {
                            val filePath = call.request.queryParameters["path"]
                            if (filePath.isNullOrBlank()) {
                                call.respond(io.ktor.http.HttpStatusCode.BadRequest, "Missing path")
                                return@get
                            }
                            val file = File(filePath)
                            if (!file.exists() || !file.isFile) {
                                call.respond(io.ktor.http.HttpStatusCode.NotFound, "File not found")
                                return@get
                            }
                            call.respondFile(file)
                        }

                        // Main WebSocket endpoint for PC Controller
                        webSocket("/ws") {
                            val token = call.request.queryParameters["token"]?.trim() ?: ""
                            val pin = call.request.queryParameters["pin"]?.trim() ?: ""
                            val expectedToken = PcRemoteClient.getDeviceToken(this@TailConnectService).trim()
                            val expectedPin = PcRemoteClient.getPin(this@TailConnectService).trim()
                            val isAuthorized = (expectedToken.isNotBlank() && token == expectedToken) ||
                                (expectedPin.isNotBlank() && pin == expectedPin)
                            if (!isAuthorized) {
                                close(CloseReason(CloseReason.Codes.VIOLATED_POLICY, "Invalid Token or PIN"))
                                return@webSocket
                            }

                            Log.i(TAG, "PC Controller connected via WebSocket!")
                            acquireActiveWakeLock(15000L)
                            activeWsSession = this
                            isSessionActive = true

                            // Send immediate initial telemetry, saved macros, initial skeleton tree, and previous SMS history
                            pushTelemetry()
                            pushSavedMacros()
                            sendInitialSkeletonTree()
                            sendScreenMetrics()
                            val initialSms = querySmsHistory(50)
                            if (initialSms.isNotEmpty()) {
                                send(Frame.Text(gson.toJson(mapOf(
                                    "type" to "sms_list",
                                    "messages" to initialSms
                                ))))
                            }

                            if (pcRemoteListener != null) {
                                send(Frame.Text(gson.toJson(mapOf("action" to "start_pc_screen_stream"))))
                                send(Frame.Text(gson.toJson(mapOf("action" to "pc_get_taskbar"))))
                            }

                            try {
                                for (frame in incoming) {
                                    if (frame is Frame.Text) {
                                        val text = frame.readText()
                                        handleIncomingMessage(text, this)
                                    } else if (frame is Frame.Binary) {
                                        val bytes = frame.readBytes()
                                        pcRemoteListener?.onPcScreenBinaryFrame(bytes)
                                    }
                                }
                            } catch (e: Exception) {
                                Log.e(TAG, "WebSocket error: ${e.message}")
                            } finally {
                                isSessionActive = false
                                isStreamPaused = true
                                activeWsSession = null
                                ScreenCaptureService.stop(this@TailConnectService)
                                CameraStreamManager.stopCamera()
                                AudioIntercomManager.releaseAll()
                                Log.i(TAG, "PC Controller session ended.")
                            }
                        }
                    }
                }.start(wait = true)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to start Ktor Server: ${e.message}")
            }
        }
    }

    private fun sendInitialSkeletonTree(session: DefaultWebSocketServerSession? = activeWsSession) {
        val service = RemoteAccessibilityService.instance
        if (service != null) {
            val (tree, metrics) = service.captureCurrentTree()
            if (tree != null) {
                val map = mapOf(
                    "type" to "skeleton_tree",
                    "tree" to tree,
                    "screenWidth" to metrics.first,
                    "screenHeight" to metrics.second
                )
                sendResponse(map, session)
            } else {
                val map = mapOf(
                    "type" to "skeleton_error",
                    "message" to "Device screen is locked or window content is not readable."
                )
                sendResponse(map, session)
            }
        } else {
            val map = mapOf(
                "type" to "skeleton_error",
                "message" to "Accessibility Service is not enabled. Please open Android Settings -> Accessibility and enable 'Testcnnct Remote Control'."
            )
            sendResponse(map, session)
        }
    }

    private suspend fun handleIncomingMessage(rawText: String, session: DefaultWebSocketServerSession? = activeWsSession) {
        val json = try {
            gson.fromJson(rawText, JsonObject::class.java)
        } catch (e: Exception) {
            return
        }

        val action = json.get("action")?.asString ?: json.get("type")?.asString ?: return

        // Forward PC responses directly to PcRemoteActivity
        if (action == "taskbar_apps") {
            pcRemoteListener?.onTaskbarApps(rawText)
            return
        }
        if (action == "pc_screen_frame") {
            val data = json.get("data")?.asString ?: return
            pcRemoteListener?.onPcScreenFrame(data)
            return
        }
        if (action == "ping") {
            val ts = json.get("timestamp")?.asLong ?: System.currentTimeMillis()
            sendResponse(mapOf("type" to "pong", "timestamp" to ts), session)
            return
        }
        if (action == "window_focused" || action == "power_status" || action == "pong") {
            pcRemoteListener?.onPcMessage(action, json)
            return
        }

        when (action) {
            "set_screen_black" -> {
                val enabled = json.get("enabled")?.asBoolean ?: false
                val access = RemoteAccessibilityService.instance
                if (access != null) {
                    val success = access.setScreenBlack(enabled)
                    sendResponse(mapOf(
                        "type" to "screen_black_state",
                        "enabled" to RemoteAccessibilityService.isScreenBlack,
                        "success" to success
                    ), session)
                } else {
                    sendResponse(mapOf(
                        "type" to "screen_black_state",
                        "enabled" to false,
                        "success" to false,
                        "error" to "Accessibility Service is not enabled"
                    ), session)
                }
            }

            "wake_screen", "wake_and_unlock" -> {
                wakeDeviceScreen(attemptDismissKeyguard = (action == "wake_and_unlock"), session = session)
            }

            "get_telemetry", "refresh_telemetry" -> {
                pushTelemetry(session)
            }

            "get_device_state", "refresh_device_state" -> {
                RemoteAccessibilityService.instance?.checkAndDispatchDeviceState(force = true)
            }

            "get_skeleton_tree", "refresh_skeleton" -> {
                sendInitialSkeletonTree(session)
            }

            "set_mode" -> {
                val newMode = json.get("mode")?.asString ?: "skeleton"
                currentMode = newMode
                Log.i(TAG, "Mode updated to: $currentMode (isStreamPaused: $isStreamPaused)")
                if (currentMode == "skeleton") {
                    RemoteAccessibilityService.instance?.stopSilentScreenStreaming()
                    ScreenCaptureService.stop(this@TailConnectService)
                    CameraStreamManager.stopCamera()
                    updateForegroundServiceType(withCamera = false, withMic = AudioIntercomManager.isMicStreaming)
                    sendInitialSkeletonTree(session)
                } else if (currentMode == "silent" || currentMode == "silent_screen") {
                    ScreenCaptureService.stop(this@TailConnectService)
                    CameraStreamManager.stopCamera()
                    updateForegroundServiceType(withCamera = false, withMic = AudioIntercomManager.isMicStreaming)
                    if (!isStreamPaused) {
                        val access = RemoteAccessibilityService.instance
                        if (access != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                            val started = access.startSilentScreenStreaming(10)
                            if (!started) {
                                sendResponse(mapOf(
                                    "type" to "stream_error",
                                    "message" to "Silent screen streaming could not be started"
                                ), session)
                            }
                        } else {
                            val msg = if (access == null) {
                                "Accessibility Service not running. Please enable Testcnnct Remote Control in Android Settings."
                            } else {
                                "Silent screen capture requires Android 11+ (API 30+)."
                            }
                            sendResponse(mapOf(
                                "type" to "stream_error",
                                "message" to msg
                            ), session)
                        }
                    }
                } else if (currentMode == "video") {
                    RemoteAccessibilityService.instance?.stopSilentScreenStreaming()
                    CameraStreamManager.stopCamera()
                    updateForegroundServiceType(withCamera = false, withMic = AudioIntercomManager.isMicStreaming)
                    sendInitialSkeletonTree(session)
                    if (!ScreenCaptureService.isStreaming && !isStreamPaused) {
                        ScreenCaptureActivity.start(this@TailConnectService)
                    }
                } else if (currentMode == "camera") {
                    RemoteAccessibilityService.instance?.stopSilentScreenStreaming()
                    ScreenCaptureService.stop(this@TailConnectService)
                    updateForegroundServiceType(withCamera = true, withMic = AudioIntercomManager.isMicStreaming)
                    if (!CameraStreamManager.isStreaming && !isStreamPaused) {
                        val requestedFront = json.get("front")?.asBoolean ?: false
                        val started = CameraStreamManager.startCamera(this@TailConnectService, front = requestedFront) { jpegBytes ->
                            broadcastVideoFrame(jpegBytes)
                        }
                        if (!started) {
                            sendResponse(mapOf(
                                "type" to "stream_error",
                                "message" to "Camera permission not granted or sensor unavailable"
                            ), session)
                        } else {
                            val inventory = CameraStreamManager.getCameraInventory(this@TailConnectService)
                            sendToPc(mapOf(
                                "type" to "camera_inventory",
                                "cameras" to inventory
                            ))
                        }
                    }
                }
            }

            "pause_stream", "stop_stream" -> {
                isStreamPaused = true
                RemoteAccessibilityService.instance?.stopSilentScreenStreaming()
                ScreenCaptureService.stop(this@TailConnectService)
                CameraStreamManager.stopCamera()
                updateForegroundServiceType(withCamera = false, withMic = AudioIntercomManager.isMicStreaming)
                Log.i(TAG, "Streaming paused by PC controller. Conserving resources.")
            }

            "resume_stream", "start_stream" -> {
                isStreamPaused = false
                Log.i(TAG, "Streaming resumed by PC controller.")
                if (currentMode == "silent" || currentMode == "silent_screen") {
                    RemoteAccessibilityService.instance?.startSilentScreenStreaming(10)
                } else if (currentMode == "video") {
                    if (!ScreenCaptureService.isStreaming) {
                        ScreenCaptureActivity.start(this@TailConnectService)
                    }
                } else if (currentMode == "camera") {
                    if (!CameraStreamManager.isStreaming) {
                        val started = CameraStreamManager.startCamera(this@TailConnectService, front = CameraStreamManager.isFacingFront()) { jpegBytes ->
                            broadcastVideoFrame(jpegBytes)
                        }
                        if (!started) {
                            sendResponse(mapOf(
                                "type" to "stream_error",
                                "message" to "Camera permission not granted or sensor unavailable"
                            ), session)
                        }
                    }
                } else if (currentMode == "skeleton") {
                    sendInitialSkeletonTree(session)
                }
            }

            "touch_tap" -> {
                if (currentMode == "camera") {
                    Log.d(TAG, "Ignored touch_tap in camera mode (phone screen protected)")
                    return
                }
                val nx = json.get("nx")?.asFloat
                val ny = json.get("ny")?.asFloat
                if (nx != null && ny != null) {
                    RemoteAccessibilityService.instance?.injectNormalizedTap(nx, ny)
                } else {
                    val x = json.get("x")?.asFloat ?: return
                    val y = json.get("y")?.asFloat ?: return
                    RemoteAccessibilityService.instance?.injectTap(x, y)
                }
            }

            "touch_swipe" -> {
                if (currentMode == "camera") {
                    Log.d(TAG, "Ignored touch_swipe in camera mode (phone screen protected)")
                    return
                }
                val startNx = json.get("startNx")?.asFloat
                val startNy = json.get("startNy")?.asFloat
                val endNx = json.get("endNx")?.asFloat
                val endNy = json.get("endNy")?.asFloat
                val durationMs = json.get("durationMs")?.asLong ?: 250L

                if (startNx != null && startNy != null && endNx != null && endNy != null) {
                    RemoteAccessibilityService.instance?.injectNormalizedSwipe(startNx, startNy, endNx, endNy, durationMs)
                } else {
                    val startX = json.get("startX")?.asFloat ?: return
                    val startY = json.get("startY")?.asFloat ?: return
                    val endX = json.get("endX")?.asFloat ?: return
                    val endY = json.get("endY")?.asFloat ?: return
                    RemoteAccessibilityService.instance?.injectSwipe(startX, startY, endX, endY, durationMs)
                }
            }

            "get_screen_metrics" -> {
                sendScreenMetrics()
            }

            "key_nav" -> {
                val key = json.get("key")?.asString ?: return
                if (key.equals("WAKE", ignoreCase = true)) {
                    wakeDeviceScreen(attemptDismissKeyguard = false, session = session)
                    return
                }
                if (currentMode == "camera") {
                    Log.d(TAG, "Ignored key_nav in camera mode")
                    return
                }
                RemoteAccessibilityService.instance?.injectGlobalAction(key)
            }

            "input_text" -> {
                if (currentMode == "camera") {
                    Log.d(TAG, "Ignored input_text in camera mode")
                    return
                }
                val text = json.get("text")?.asString ?: return
                RemoteAccessibilityService.instance?.injectText(text)
            }

            "get_macros" -> {
                pushSavedMacros(session)
            }

            "save_macro" -> {
                val macroObj = if (json.has("macro") && json.get("macro").isJsonObject) {
                    json.getAsJsonObject("macro")
                } else {
                    json
                }
                val parsed = try {
                    gson.fromJson(macroObj, SavedMacro::class.java)
                } catch (_: Exception) {
                    null
                }
                if (parsed == null || parsed.name.isBlank() || parsed.steps.isEmpty()) {
                    sendResponse(mapOf(
                        "type" to "macro_save_status",
                        "success" to false,
                        "error" to "Macro requires a name and at least one step"
                    ), session)
                    return
                }
                val updated = MacroStoreManager.saveMacro(this@TailConnectService, parsed)
                val savedItem = updated.firstOrNull()
                sendResponse(mapOf(
                    "type" to "macro_save_status",
                    "success" to true,
                    "macroId" to (savedItem?.id ?: parsed.id),
                    "name" to (savedItem?.name ?: parsed.name)
                ), session)
                pushSavedMacros(session)
            }

            "delete_macro" -> {
                val macroId = json.get("macroId")?.asString ?: return
                MacroStoreManager.deleteMacro(this@TailConnectService, macroId)
                pushSavedMacros(session)
            }

            "run_macro" -> {
                val macroId = json.get("macroId")?.asString ?: return
                val repeat = json.get("repeat")?.asInt ?: 1
                val speed = json.get("speed")?.asFloat ?: 1.0f
                val macro = MacroStoreManager.getMacro(this@TailConnectService, macroId)
                if (macro == null) {
                    emitMacroStatus(
                        state = "error",
                        macroId = macroId,
                        name = json.get("name")?.asString ?: "Macro",
                        message = "Macro not found in phone storage",
                        session = session
                    )
                    return
                }
                startMacroRunner(macro, repeat, speed, session)
            }

            "stop_macro" -> {
                val wasRunning = macroJob?.isActive == true
                macroJob?.cancel()
                if (!wasRunning) {
                    emitMacroStatus(
                        state = "stopped",
                        macroId = json.get("macroId")?.asString ?: "",
                        name = json.get("name")?.asString ?: "Macro",
                        session = session
                    )
                }
            }

            "open_url" -> {
                val url = json.get("url")?.asString ?: return
                openUrl(url)
            }

            "make_call" -> {
                val number = json.get("number")?.asString ?: return
                makeCall(number)
            }

            "list_dir" -> {
                val path = json.get("path")?.asString
                val result = FileServerManager.listDirectory(path)
                val response = mapOf(
                    "type" to "file_list",
                    "path" to result.path,
                    "files" to result.files,
                    "allFilesAccess" to result.allFilesAccess
                )
                sendResponse(response, session)
            }

            "file_copy" -> {
                val src = json.get("src")?.asString ?: ""
                val destDir = json.get("destDir")?.asString ?: ""
                val ok = FileServerManager.copyFileOrDir(src, destDir)
                sendResponse(mapOf(
                    "type" to "file_op_result",
                    "op" to "copy",
                    "success" to ok,
                    "path" to destDir
                ), session)
            }

            "file_move" -> {
                val src = json.get("src")?.asString ?: ""
                val destDir = json.get("destDir")?.asString ?: ""
                val ok = FileServerManager.moveFileOrDir(src, destDir)
                sendResponse(mapOf(
                    "type" to "file_op_result",
                    "op" to "move",
                    "success" to ok,
                    "path" to destDir
                ), session)
            }

            "file_delete" -> {
                val path = json.get("path")?.asString ?: ""
                val ok = FileServerManager.deleteFileOrDir(path)
                sendResponse(mapOf(
                    "type" to "file_op_result",
                    "op" to "delete",
                    "success" to ok
                ), session)
            }

            "file_rename" -> {
                val path = json.get("path")?.asString ?: ""
                val newName = json.get("newName")?.asString ?: ""
                val ok = FileServerManager.renameFileOrDir(path, newName)
                sendResponse(mapOf(
                    "type" to "file_op_result",
                    "op" to "rename",
                    "success" to ok
                ), session)
            }

            "install_apk" -> {
                val path = json.get("path")?.asString ?: ""
                val result = installApk(path)
                sendResponse(mapOf(
                    "type" to "apk_install_status",
                    "path" to path,
                    "success" to result.first,
                    "message" to result.second
                ), session)
            }

            "set_wallpaper" -> {
                val path = json.get("path")?.asString ?: ""
                val result = setWallpaper(path)
                sendResponse(mapOf(
                    "type" to "wallpaper_status",
                    "path" to path,
                    "success" to result.first,
                    "message" to result.second
                ), session)
            }

            "phone_file_upload_start" -> {
                val uploadId = json.get("uploadId")?.asString ?: return
                val fileName = json.get("fileName")?.asString ?: "file_${System.currentTimeMillis()}"
                val totalSize = json.get("totalSize")?.asLong ?: 0L
                val targetDirStr = json.get("targetDir")?.asString
                val targetDir = if (!targetDirStr.isNullOrBlank()) {
                    File(targetDirStr).apply { if (!exists()) mkdirs() }
                } else {
                    File(android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS), "Testcnnct").apply { mkdirs() }
                }
                val targetFile = File(targetDir, fileName)
                try {
                    val fos = FileOutputStream(targetFile)
                    activePhoneFileUploads[uploadId] = ActivePhoneFileUpload(uploadId, targetFile, fos, totalSize, 0L)
                    Log.i(TAG, "Initiated upload from PC: ${targetFile.absolutePath} ($totalSize bytes)")
                } catch (e: Exception) {
                    Log.e(TAG, "Failed to start phone file upload: ${e.message}")
                    sendResponse(mapOf(
                        "type" to "phone_file_upload_status",
                        "uploadId" to uploadId,
                        "fileName" to fileName,
                        "success" to false,
                        "error" to (e.message ?: "Failed to open file for write")
                    ), session)
                }
            }

            "phone_file_upload_chunk" -> {
                val uploadId = json.get("uploadId")?.asString ?: return
                val active = activePhoneFileUploads[uploadId] ?: return
                val chunkBase64 = json.get("chunk")?.asString ?: return
                try {
                    val bytes = android.util.Base64.decode(chunkBase64, android.util.Base64.DEFAULT)
                    active.outputStream.write(bytes)
                    active.writtenBytes += bytes.size
                } catch (e: Exception) {
                    Log.e(TAG, "Failed to write upload chunk: ${e.message}")
                }
            }

            "phone_file_upload_complete" -> {
                val uploadId = json.get("uploadId")?.asString ?: return
                val active = activePhoneFileUploads.remove(uploadId) ?: return
                try {
                    active.outputStream.flush()
                    active.outputStream.close()
                    try {
                        android.media.MediaScannerConnection.scanFile(
                            applicationContext,
                            arrayOf(active.file.absolutePath),
                            null,
                            null
                        )
                    } catch (_: Exception) {}
                    Log.i(TAG, "Completed upload from PC: ${active.file.absolutePath} (${active.writtenBytes} bytes)")
                    sendResponse(mapOf(
                        "type" to "phone_file_upload_status",
                        "uploadId" to uploadId,
                        "fileName" to active.file.name,
                        "path" to active.file.absolutePath,
                        "size" to active.writtenBytes,
                        "success" to true
                    ), session)
                } catch (e: Exception) {
                    Log.e(TAG, "Failed to complete upload: ${e.message}")
                    sendResponse(mapOf(
                        "type" to "phone_file_upload_status",
                        "uploadId" to uploadId,
                        "fileName" to active.file.name,
                        "success" to false,
                        "error" to (e.message ?: "Failed to close file stream")
                    ), session)
                }
            }

            "cancel_phone_file_upload" -> {
                val uploadId = json.get("uploadId")?.asString ?: return
                val active = activePhoneFileUploads.remove(uploadId)
                if (active != null) {
                    try {
                        active.outputStream.close()
                        active.file.delete()
                    } catch (_: Exception) {}
                    Log.i(TAG, "Cancelled upload from PC: ${active.file.name}")
                }
            }

            "phone_file_download_request" -> {
                val downloadId = json.get("downloadId")?.asString ?: return
                val filePath = json.get("path")?.asString ?: return
                cancelledPhoneDownloads.remove(downloadId)
                serviceScope.launch(Dispatchers.IO) {
                    try {
                        val file = File(filePath)
                        if (!file.exists() || !file.isFile || !file.canRead()) {
                            sendResponse(mapOf(
                                "type" to "phone_file_download_meta",
                                "downloadId" to downloadId,
                                "success" to false,
                                "error" to "File not found or unreadable"
                            ), session)
                            return@launch
                        }

                        val totalSize = file.length()
                        val fileName = file.name
                        sendResponse(mapOf(
                            "type" to "phone_file_download_meta",
                            "downloadId" to downloadId,
                            "fileName" to fileName,
                            "fileSize" to totalSize,
                            "success" to true
                        ), session)

                        // Stream file chunks in 64KB blocks over WebSocket
                        val buffer = ByteArray(64 * 1024)
                        var bytesSent = 0L
                        FileInputStream(file).use { fis ->
                            var chunkIdx = 0
                            var bytesRead: Int
                            while (fis.read(buffer).also { bytesRead = it } != -1) {
                                if (cancelledPhoneDownloads.contains(downloadId)) {
                                    cancelledPhoneDownloads.remove(downloadId)
                                    Log.i(TAG, "Download $downloadId cancelled by client")
                                    return@launch
                                }
                                bytesSent += bytesRead
                                val isLast = (bytesSent >= totalSize) || (bytesRead < buffer.size)
                                val chunkData = if (bytesRead == buffer.size) buffer else buffer.copyOf(bytesRead)
                                val base64 = android.util.Base64.encodeToString(chunkData, android.util.Base64.NO_WRAP)
                                sendResponse(mapOf(
                                    "type" to "phone_file_download_chunk",
                                    "downloadId" to downloadId,
                                    "chunkIndex" to chunkIdx++,
                                    "data" to base64,
                                    "isLast" to isLast
                                ), session)
                                if (isLast) break
                            }
                        }
                    } catch (e: Exception) {
                        Log.e(TAG, "Error streaming download $downloadId: ${e.message}")
                        sendResponse(mapOf(
                            "type" to "phone_file_download_chunk",
                            "downloadId" to downloadId,
                            "error" to (e.message ?: "Read error"),
                            "isLast" to true
                        ), session)
                    }
                }
            }

            "phone_file_download_cancel" -> {
                val downloadId = json.get("downloadId")?.asString ?: return
                cancelledPhoneDownloads.add(downloadId)
            }

            "play_phone_audio" -> {
                val filePath = json.get("path")?.asString ?: return
                val fileName = json.get("name")?.asString ?: File(filePath).name
                serviceScope.launch(Dispatchers.Main) {
                    try {
                        phoneAudioPlayer?.stop()
                        phoneAudioPlayer?.release()
                        phoneAudioPlayer = null

                        val file = File(filePath)
                        if (!file.exists() || !file.isFile || !file.canRead()) {
                            sendResponse(mapOf(
                                "type" to "phone_audio_status",
                                "status" to "error",
                                "message" to "Audio file not found or unreadable on phone: $fileName"
                            ), session)
                            return@launch
                        }

                        val player = MediaPlayer().apply {
                            setDataSource(file.absolutePath)
                            setAudioAttributes(
                                android.media.AudioAttributes.Builder()
                                    .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
                                    .setContentType(android.media.AudioAttributes.CONTENT_TYPE_MUSIC)
                                    .build()
                            )
                            prepare()
                            start()
                            setOnCompletionListener {
                                it.release()
                                phoneAudioPlayer = null
                                Log.i(TAG, "Phone audio finished playing: $fileName")
                                sendResponse(mapOf(
                                    "type" to "phone_audio_status",
                                    "status" to "stopped",
                                    "path" to filePath,
                                    "name" to fileName
                                ), session)
                            }
                            setOnErrorListener { _, what, extra ->
                                Log.e(TAG, "MediaPlayer error: what=$what, extra=$extra")
                                sendResponse(mapOf(
                                    "type" to "phone_audio_status",
                                    "status" to "error",
                                    "message" to "Playback error ($what, $extra)"
                                ), session)
                                true
                            }
                        }
                        phoneAudioPlayer = player
                        Log.i(TAG, "Started phone audio playback on physical speaker: ${file.absolutePath}")
                        sendResponse(mapOf(
                            "type" to "phone_audio_status",
                            "status" to "playing",
                            "path" to filePath,
                            "name" to fileName,
                            "duration" to player.duration
                        ), session)
                    } catch (e: Exception) {
                        Log.e(TAG, "Failed playing audio on phone: ${e.message}")
                        sendResponse(mapOf(
                            "type" to "phone_audio_status",
                            "status" to "error",
                            "message" to (e.message ?: "Failed to initialize playback")
                        ), session)
                    }
                }
            }

            "stop_phone_audio" -> {
                serviceScope.launch(Dispatchers.Main) {
                    try {
                        phoneAudioPlayer?.stop()
                        phoneAudioPlayer?.release()
                    } catch (_: Exception) {}
                    phoneAudioPlayer = null
                    Log.i(TAG, "Stopped phone audio playback")
                    sendResponse(mapOf(
                        "type" to "phone_audio_status",
                        "status" to "stopped"
                    ), session)
                }
            }



            "get_sms" -> {
                val history = querySmsHistory(100)
                val response = mapOf(
                    "type" to "sms_list",
                    "messages" to history
                )
                sendResponse(response, session)
            }

            "send_sms" -> {
                val recipient = json.get("recipient")?.asString ?: json.get("to")?.asString
                val messageText = json.get("message")?.asString ?: json.get("text")?.asString
                if (!recipient.isNullOrBlank() && !messageText.isNullOrBlank()) {
                    val (success, error) = sendSmsMessage(recipient, messageText)
                    sendResponse(mapOf(
                        "type" to "sms_send_status",
                        "success" to success,
                        "recipient" to recipient,
                        "message" to messageText,
                        "error" to (error ?: "")
                    ), session)
                } else {
                    sendResponse(mapOf(
                        "type" to "sms_send_status",
                        "success" to false,
                        "error" to "Missing recipient or message text"
                    ), session)
                }
            }

            "get_contacts" -> {
                val contacts = queryContacts(250)
                sendResponse(mapOf(
                    "type" to "contacts_list",
                    "contacts" to contacts
                ), session)
            }

            "switch_camera" -> {
                val target = json.get("target")?.asString?.lowercase()
                val frontBool = if (json.has("front")) json.get("front")?.asBoolean else null
                val explicitFront: Boolean? = when {
                    frontBool != null -> frontBool
                    target == "front" -> true
                    target == "back" || target == "rear" -> false
                    else -> null
                }
                val switched = CameraStreamManager.switchCamera(this@TailConnectService, explicitFront)
                if (!switched) {
                    sendResponse(mapOf(
                        "type" to "stream_error",
                        "message" to "Camera sensor switch could not be initiated"
                    ), session)
                }
            }

            "toggle_torch" -> {
                val torchOn = CameraStreamManager.toggleTorch(this@TailConnectService)
                sendResponse(mapOf(
                    "type" to "torch_status",
                    "enabled" to torchOn
                ), session)
            }

            "start_mic_stream" -> {
                updateForegroundServiceType(withCamera = (currentMode == "camera"), withMic = true)
                isSendingMicAudio.set(false)
                val started = AudioIntercomManager.startMicStream(this@TailConnectService) { pcmBytes ->
                    if (!isSendingMicAudio.compareAndSet(false, true)) {
                        return@startMicStream
                    }
                    val base64 = android.util.Base64.encodeToString(pcmBytes, android.util.Base64.NO_WRAP)
                    sendResponse(mapOf(
                        "type" to "mic_audio",
                        "data" to base64
                    ), session)
                    isSendingMicAudio.set(false)
                }
                if (!started) {
                    updateForegroundServiceType(withCamera = (currentMode == "camera"), withMic = false)
                    sendResponse(mapOf(
                        "type" to "mic_error",
                        "message" to "Microphone permission not granted or microphone hardware unavailable"
                    ), session)
                }
                sendResponse(mapOf(
                    "type" to "mic_status",
                    "streaming" to started
                ), session)
            }

            "stop_mic_stream" -> {
                AudioIntercomManager.stopMicStream()
                updateForegroundServiceType(withCamera = (currentMode == "camera"), withMic = false)
                sendResponse(mapOf(
                    "type" to "mic_status",
                    "streaming" to false
                ), session)
            }

            "speaker_audio" -> {
                val data = json.get("data")?.asString
                if (!data.isNullOrBlank()) {
                    try {
                        val pcmBytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT)
                        AudioIntercomManager.playAudioChunk(this@TailConnectService, pcmBytes)
                    } catch (e: Exception) {
                        Log.w(TAG, "Failed to decode speaker audio chunk: ${e.message}")
                    }
                }
            }

            "set_speaker_volume" -> {
                val vol = json.get("volume")?.asInt ?: 80
                AudioIntercomManager.setSpeakerVolume(this@TailConnectService, vol)
            }

            "play_chime" -> {
                AudioIntercomManager.playAttentionChime()
            }

            "get_location" -> {
                DeviceLocatorManager.fetchSinglePing(this@TailConnectService) { result ->
                    val resp = mapOf(
                        "type" to "location_update",
                        "success" to result.success,
                        "latitude" to result.latitude,
                        "longitude" to result.longitude,
                        "accuracy" to result.accuracy,
                        "altitude" to result.altitude,
                        "speed" to result.speed,
                        "bearing" to result.bearing,
                        "provider" to result.provider,
                        "timestamp" to result.timestamp,
                        "error" to (result.error ?: "")
                    )
                    sendResponse(resp, session)
                }
            }

            "ring_phone" -> {
                DeviceRingerManager.startRinging(this@TailConnectService) {
                    sendResponse(mapOf(
                        "type" to "ring_status",
                        "isRinging" to true
                    ), session)
                }
            }

            "stop_ring_phone" -> {
                DeviceRingerManager.stopRinging(this@TailConnectService) {
                    sendResponse(mapOf(
                        "type" to "ring_status",
                        "isRinging" to false
                    ), session)
                }
            }

            "session_close" -> {
                isSessionActive = false
            }
        }
    }

    private fun querySmsHistory(limit: Int = 100): List<Map<String, Any>> {
        val list = mutableListOf<Map<String, Any>>()
        try {
            val uri = Telephony.Sms.CONTENT_URI
            val projection = arrayOf(
                Telephony.Sms._ID,
                Telephony.Sms.ADDRESS,
                Telephony.Sms.BODY,
                Telephony.Sms.DATE,
                Telephony.Sms.TYPE
            )
            val cursor = contentResolver.query(
                uri,
                projection,
                null,
                null,
                "${Telephony.Sms.DATE} DESC"
            )
            cursor?.use {
                val addressIdx = it.getColumnIndex(Telephony.Sms.ADDRESS)
                val bodyIdx = it.getColumnIndex(Telephony.Sms.BODY)
                val dateIdx = it.getColumnIndex(Telephony.Sms.DATE)
                val typeIdx = it.getColumnIndex(Telephony.Sms.TYPE)

                var count = 0
                while (it.moveToNext() && count < limit) {
                    val sender = if (addressIdx != -1) it.getString(addressIdx) ?: "Unknown" else "Unknown"
                    val body = if (bodyIdx != -1) it.getString(bodyIdx) ?: "" else ""
                    val date = if (dateIdx != -1) it.getLong(dateIdx) else System.currentTimeMillis()
                    val type = if (typeIdx != -1) it.getInt(typeIdx) else 1

                    list.add(
                        mapOf(
                            "sender" to sender,
                            "body" to body,
                            "date" to date,
                            "type" to if (type == Telephony.Sms.MESSAGE_TYPE_SENT) "sent" else "inbox"
                        )
                    )
                    count++
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to query SMS history: ${e.message}")
        }
        return list
    }

    private fun openUrl(urlStr: String) {
        try {
            ActionDispatcherActivity.dispatch(this, "open_url", urlStr)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to dispatch openUrl: ${e.message}")
            notifyActionResult("open_url", false, urlStr, e.message)
        }
    }

    private fun makeCall(phoneNumber: String) {
        try {
            ActionDispatcherActivity.dispatch(this, "make_call", phoneNumber)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to dispatch makeCall: ${e.message}")
            notifyActionResult("make_call", false, phoneNumber, e.message)
        }
    }

    private fun sendSmsMessage(recipient: String, message: String): Pair<Boolean, String?> {
        return try {
            val cleanRecipient = recipient.replace("[^0-9+]".toRegex(), "")
            if (cleanRecipient.isBlank()) {
                return Pair(false, "Invalid recipient phone number")
            }

            val smsHash = "$cleanRecipient:${message.trim()}"
            val now = System.currentTimeMillis()
            if (smsHash == lastSentSmsHash && (now - lastSentSmsTime) < 4000L) {
                Log.w(TAG, "Suppressed duplicate SMS dispatch to $cleanRecipient within 4s window.")
                return Pair(true, null)
            }
            lastSentSmsHash = smsHash
            lastSentSmsTime = now

            val smsManager = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                getSystemService(android.telephony.SmsManager::class.java)
            } else {
                @Suppress("DEPRECATION")
                android.telephony.SmsManager.getDefault()
            }
            val parts = smsManager.divideMessage(message)
            if (parts.size > 1) {
                smsManager.sendMultipartTextMessage(cleanRecipient, null, parts, null, null)
            } else {
                smsManager.sendTextMessage(cleanRecipient, null, message, null, null)
            }
            Log.i(TAG, "Sent SMS to $cleanRecipient: $message")

            // Optimistically record in local sent provider if system allows
            try {
                val values = android.content.ContentValues().apply {
                    put(Telephony.Sms.ADDRESS, cleanRecipient)
                    put(Telephony.Sms.BODY, message)
                    put(Telephony.Sms.DATE, System.currentTimeMillis())
                    put(Telephony.Sms.TYPE, Telephony.Sms.MESSAGE_TYPE_SENT)
                    put(Telephony.Sms.READ, 1)
                }
                contentResolver.insert(Telephony.Sms.Sent.CONTENT_URI, values)
            } catch (ce: Exception) {
                Log.w(TAG, "Notice recording sent SMS into provider: ${ce.message}")
            }

            Pair(true, null)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to send SMS to $recipient: ${e.message}")
            Pair(false, e.message ?: "Carrier cellular transmission failed")
        }
    }

    private fun queryContacts(limit: Int = 250): List<Map<String, String>> {
        val list = mutableListOf<Map<String, String>>()
        try {
            val uri = android.provider.ContactsContract.CommonDataKinds.Phone.CONTENT_URI
            val projection = arrayOf(
                android.provider.ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                android.provider.ContactsContract.CommonDataKinds.Phone.NUMBER
            )
            val cursor = contentResolver.query(
                uri,
                projection,
                null,
                null,
                "${android.provider.ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} ASC"
            )
            cursor?.use {
                val nameIdx = it.getColumnIndex(android.provider.ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME)
                val numIdx = it.getColumnIndex(android.provider.ContactsContract.CommonDataKinds.Phone.NUMBER)
                var count = 0
                while (it.moveToNext() && count < limit) {
                    val name = if (nameIdx != -1) it.getString(nameIdx) ?: "Unknown" else "Unknown"
                    val number = if (numIdx != -1) it.getString(numIdx) ?: "" else ""
                    if (number.isNotBlank()) {
                        list.add(mapOf("name" to name, "number" to number))
                        count++
                    }
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to query contacts: ${e.message}")
        }
        return list
    }

    private fun installApk(path: String): Pair<Boolean, String> {
        return try {
            val file = File(path)
            if (!file.exists() || !file.isFile) {
                return Pair(false, "APK file does not exist at $path")
            }
            val uri = androidx.core.content.FileProvider.getUriForFile(
                applicationContext,
                "${applicationContext.packageName}.fileprovider",
                file
            )
            val intent = android.content.Intent(android.content.Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                flags = android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION or android.content.Intent.FLAG_ACTIVITY_NEW_TASK
            }
            applicationContext.startActivity(intent)
            Pair(true, "Install prompt initiated for ${file.name}")
        } catch (e: Exception) {
            Log.e(TAG, "installApk failed: ${e.message}", e)
            Pair(false, e.message ?: "Failed to launch installer")
        }
    }

    private fun setWallpaper(path: String): Pair<Boolean, String> {
        return try {
            val file = File(path)
            if (!file.exists() || !file.isFile) {
                return Pair(false, "Image file does not exist at $path")
            }
            val bitmap = android.graphics.BitmapFactory.decodeFile(file.absolutePath)
                ?: return Pair(false, "Failed to decode image bitmap")
            val wm = android.app.WallpaperManager.getInstance(applicationContext)
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.N) {
                wm.setBitmap(bitmap, null, true, android.app.WallpaperManager.FLAG_SYSTEM or android.app.WallpaperManager.FLAG_LOCK)
            } else {
                wm.setBitmap(bitmap)
            }
            Pair(true, "Wallpaper updated successfully")
        } catch (e: Exception) {
            Log.e(TAG, "setWallpaper failed: ${e.message}", e)
            Pair(false, e.message ?: "Failed to set wallpaper")
        }
    }
}
