package com.integrate.core

import android.app.AlarmManager
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.app.role.RoleManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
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
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import android.Manifest
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import androidx.core.content.ContextCompat
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import android.media.MediaPlayer
import java.util.concurrent.ConcurrentHashMap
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
        const val ACTION_WATCHDOG_TICK = "com.integrate.core.WATCHDOG_TICK"
        private const val WATCHDOG_INTERVAL_MS = 60000L // 60 seconds
        private const val INTERNAL_UPDATE_UPLOAD_DIR = "__rp_internal_app_update__"
        private const val INTERNAL_UPDATE_SUBDIR = "rp_self_update"

        var instance: TailConnectService? = null
            private set

        private var activeWsSession: LocalControlServer.WsSession? = null
        private val companionExceptionHandler = CoroutineExceptionHandler { _, throwable ->
            Log.e(TAG, "Background transport coroutine notice: ${throwable.message}", throwable)
        }
        private val companionScope = CoroutineScope(Dispatchers.IO + SupervisorJob() + companionExceptionHandler)
        private var pcRemoteListener: PcRemoteEventListener? = null
        private const val STREAM_MAGIC_I: Byte = 0x49 // 'I'
        private const val STREAM_MAGIC_R: Byte = 0x52 // 'R'
        private const val STREAM_MAGIC_P: Byte = 0x50 // 'P'
        private const val CHANNEL_SCREEN: Byte = 0x01
        private const val CHANNEL_CAMERA: Byte = 0x02

        @Volatile private var currentScreenMode: String = "idle" // "idle", "skeleton", "video", "silent"
        private var isSessionActive: Boolean = false
        @Volatile private var isScreenPaused: Boolean = true
        @Volatile private var isCameraActiveRequested: Boolean = false
        private val isSendingScreenFrame = AtomicBoolean(false)
        private val isSendingCameraFrame = AtomicBoolean(false)
        private val isSendingMicAudio = AtomicBoolean(false)
        private val streamControlMutex = Mutex()
        private val aliasSwitchMutex = Mutex()
        @Volatile private var lastAliasSwitchAtMs: Long = 0L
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
            companionScope.launch {
                try {
                    session.sendText(jsonStr)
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

        fun notifyApkInstallStatus(path: String, success: Boolean, message: String) {
            sendToPc(
                mapOf(
                    "type" to "apk_install_status",
                    "path" to path,
                    "success" to success,
                    "message" to message
                )
            )
        }

        fun isCallScreeningRoleHeld(context: Context): Boolean {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
            return try {
                val rm = context.getSystemService(RoleManager::class.java)
                rm != null && rm.isRoleAvailable(RoleManager.ROLE_CALL_SCREENING) && rm.isRoleHeld(RoleManager.ROLE_CALL_SCREENING)
            } catch (_: Exception) {
                false
            }
        }

        fun notifyBlockedNumbersSync(context: Context) {
            val entries = BlockedNumberStoreManager.loadAll(context)
            sendToPc(mapOf(
                "type" to "blocked_numbers_list",
                "numbers" to entries,
                "callScreeningActive" to isCallScreeningRoleHeld(context)
            ))
        }

        fun notifyDeviceAdminChanged(context: Context, enabled: Boolean, disableRequested: Boolean = false) {
            sendToPc(mapOf(
                "type" to "device_admin_state",
                "active" to enabled,
                "disableRequested" to disableRequested,
                "timestamp" to System.currentTimeMillis()
            ))
            instance?.let { service ->
                if (isPcConnected()) {
                    service.pushTelemetry()
                }
            }
        }

        internal fun notifyDevicePermissionsSnapshot(context: Context, session: LocalControlServer.WsSession? = activeWsSession) {
            val s = instance ?: return
            val items = IntegratePermissionHelper.getPermissionsSnapshot(context.applicationContext)
            val grantedCount = items.count { it["granted"] == true }
            s.sendResponse(mapOf(
                "type" to "device_permissions_snapshot",
                "grantedCount" to grantedCount,
                "totalCount" to items.size,
                "permissions" to items
            ), session)
        }

        fun notifyContactsAccessGranted() {
            instance?.let { service ->
                service.registerContactsObserver()
                if (isPcConnected()) {
                    service.pushContactsChunked()
                }
            }
        }

        fun notifyBlockedCallIntercepted(context: Context, entry: BlockedNumberEntry, incomingNumber: String) {
            sendToPc(mapOf(
                "type" to "blocked_call_intercepted",
                "number" to incomingNumber,
                "label" to entry.label,
                "blockedCallsCount" to entry.blockedCallsCount,
                "timestamp" to System.currentTimeMillis()
            ))
            notifyBlockedNumbersSync(context)
        }

        fun isSkeletonModeActive(): Boolean =
            (isSessionActive || PcRemoteClient.isConnected() || AnoWebRtcManager.isConnected()) &&
                !isScreenPaused &&
                currentScreenMode == "skeleton"

        private fun wrapTaggedFrame(channelByte: Byte, payload: ByteArray): ByteArray {
            val packet = ByteArray(4 + payload.size)
            packet[0] = STREAM_MAGIC_I
            packet[1] = STREAM_MAGIC_R
            packet[2] = STREAM_MAGIC_P
            packet[3] = channelByte
            System.arraycopy(payload, 0, packet, 4, payload.size)
            return packet
        }

        private fun sendTaggedBinaryFrame(channelByte: Byte, bytes: ByteArray, inFlightFlag: AtomicBoolean) {
            val packet = wrapTaggedFrame(channelByte, bytes)

            if (AnoWebRtcManager.isConnected()) {
                AnoWebRtcManager.sendBinary(packet)
            }

            val session = activeWsSession ?: return
            // Drop frame for this channel only if a prior frame on the same channel is still in flight
            if (!inFlightFlag.compareAndSet(false, true)) {
                return
            }

            companionScope.launch {
                try {
                    session.sendBinary(packet)
                } catch (_: Exception) {
                    // Skip frame on transient socket error
                } finally {
                    inFlightFlag.set(false)
                }
            }
        }

        fun broadcastScreenFrame(bytes: ByteArray) {
            if (isScreenPaused) return
            sendTaggedBinaryFrame(CHANNEL_SCREEN, bytes, isSendingScreenFrame)
        }

        fun broadcastCameraFrame(bytes: ByteArray) {
            if (!isCameraActiveRequested && !CameraStreamManager.isStreaming) return
            sendTaggedBinaryFrame(CHANNEL_CAMERA, bytes, isSendingCameraFrame)
        }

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
            companionScope.launch {
                try {
                    session.sendText(jsonStr)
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

        private val UPLOAD_ACTIONS = setOf(
            "phone_file_upload_start",
            "phone_file_upload_chunk",
            "phone_file_upload_complete",
            "cancel_phone_file_upload"
        )

        fun handleRemoteControlMessage(rawText: String) {
            val s = instance ?: return
            if (rawText.contains("phone_file_upload")) {
                try {
                    val json = gson.fromJson(rawText, JsonObject::class.java)
                    val action = json?.get("action")?.asString ?: json?.get("type")?.asString ?: ""
                    if (action in UPLOAD_ACTIONS) {
                        s.enqueueUploadCommand(action, json, activeWsSession)
                        return
                    }
                } catch (_: Exception) {}
            }
            s.serviceScope.launch(Dispatchers.IO) {
                s.handleIncomingMessage(rawText, activeWsSession)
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
            companionScope.launch {
                try {
                    session.sendText(jsonStr)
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

    private val serviceExceptionHandler = CoroutineExceptionHandler { _, throwable ->
        Log.e(TAG, "Service background coroutine notice: ${throwable.message}", throwable)
    }
    private val serviceScope = CoroutineScope(Dispatchers.Default + SupervisorJob() + serviceExceptionHandler)

    internal data class UploadCommand(
        val action: String,
        val json: JsonObject,
        val session: LocalControlServer.WsSession?
    )

    data class ActivePhoneFileUpload(
        val uploadId: String,
        val tempFile: File,
        val targetFile: File,
        val outputStream: BufferedOutputStream,
        val totalSize: Long,
        val expectedSha256: String?,
        val digest: MessageDigest,
        val isInternalUpdate: Boolean = false,
        var writtenBytes: Long = 0L,
        var nextChunkIndex: Int = 0,
        val headerMagic: ByteArray = ByteArray(4),
        var headerFilled: Int = 0,
        var failureReason: String? = null
    )
    private val uploadCommandChannel = Channel<UploadCommand>(Channel.UNLIMITED)
    private val activePhoneFileUploads = ConcurrentHashMap<String, ActivePhoneFileUpload>()
    private val cancelledPhoneDownloads = ConcurrentHashMap.newKeySet<String>()
    private var phoneAudioPlayer: MediaPlayer? = null
    @Volatile private var macroJob: Job? = null
    @Volatile private var activeMacroRunId: String? = null
    @Volatile private var postPopupMacroJob: Job? = null
    private var contactsObserver: android.database.ContentObserver? = null
    private var contactsDebounceJob: Job? = null
    private val contactsSyncMutex = Mutex()
    private var packageChangeReceiver: BroadcastReceiver? = null
    private var appsDebounceJob: Job? = null

    private var localControlServer: LocalControlServer? = null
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
            val notification = createNotification("Background service active")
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
        startLocalServer()
        startUploadWorker()
        startTelemetryTicker()
        MacroStoreManager.ensureDefaultUninMacro(applicationContext)

        // Launch ultra-low-power passive background sentinel if paired
        PcRemoteClient.startBackgroundSentinel(this)
        registerContactsObserver()
        registerPackageChangeReceiver()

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
                "channel" to "camera",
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

    private fun ensureCameraStreaming(front: Boolean, session: LocalControlServer.WsSession?) {
        updateForegroundServiceType(
            withCamera = true,
            withMic = AudioIntercomManager.isMicStreaming
        )
        if (!CameraStreamManager.isStreaming) {
            val started = CameraStreamManager.startCamera(this@TailConnectService, front = front) { jpegBytes ->
                broadcastCameraFrame(jpegBytes)
            }
            if (!started) {
                isCameraActiveRequested = false
                sendResponse(mapOf(
                    "type" to "stream_error",
                    "channel" to "camera",
                    "message" to "Camera permission not granted or sensor unavailable"
                ), session)
                sendResponse(mapOf(
                    "type" to "camera_info",
                    "facing" to if (front) "front" else "back",
                    "streaming" to false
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

    private fun applyScreenMode(requestedMode: String, paused: Boolean, session: LocalControlServer.WsSession?) {
        currentScreenMode = requestedMode
        isScreenPaused = paused || requestedMode == "idle"
        Log.i(TAG, "Screen channel updated: mode=$currentScreenMode, isScreenPaused=$isScreenPaused (cameraActive=$isCameraActiveRequested)")

        if (isScreenPaused || currentScreenMode == "idle") {
            RemoteAccessibilityService.instance?.stopSilentScreenStreaming()
            ScreenCaptureService.stop(this@TailConnectService)
            return
        }

        when (currentScreenMode) {
            "skeleton" -> {
                RemoteAccessibilityService.instance?.stopSilentScreenStreaming()
                ScreenCaptureService.stop(this@TailConnectService)
                sendInitialSkeletonTree(session)
            }
            "silent", "silent_screen" -> {
                ScreenCaptureService.stop(this@TailConnectService)
                val access = RemoteAccessibilityService.instance
                if (access != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val started = access.startSilentScreenStreaming(10)
                    if (!started) {
                        sendResponse(mapOf(
                            "type" to "stream_error",
                            "channel" to "screen",
                            "message" to "Silent screen streaming could not be started"
                        ), session)
                    }
                } else {
                    val msg = if (access == null) {
                        "Accessibility Service not running. Please enable '${accessibilityServiceLabel()}' in Android Settings."
                    } else {
                        "Silent screen capture requires Android 11+ (API 30+)."
                    }
                    sendResponse(mapOf(
                        "type" to "stream_error",
                        "channel" to "screen",
                        "message" to msg
                    ), session)
                }
            }
            "video" -> {
                RemoteAccessibilityService.instance?.stopSilentScreenStreaming()
                sendInitialSkeletonTree(session)
                if (!ScreenCaptureService.isStreaming) {
                    ScreenCaptureActivity.start(this@TailConnectService)
                }
            }
        }
    }

    private fun startOrResumeCamera(explicitFront: Boolean?, session: LocalControlServer.WsSession?) {
        isCameraActiveRequested = true
        val targetFront = explicitFront ?: CameraStreamManager.isFacingFront()
        if (CameraStreamManager.isStreaming && explicitFront != null && explicitFront != CameraStreamManager.isFacingFront()) {
            val switched = CameraStreamManager.switchCamera(this@TailConnectService, explicitFront)
            if (!switched) {
                sendResponse(mapOf(
                    "type" to "stream_error",
                    "channel" to "camera",
                    "message" to "Camera sensor switch could not be initiated"
                ), session)
            }
            return
        }
        ensureCameraStreaming(targetFront, session)
    }

    private fun stopCameraChannel() {
        isCameraActiveRequested = false
        CameraStreamManager.stopCamera()
        updateForegroundServiceType(withCamera = false, withMic = AudioIntercomManager.isMicStreaming)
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
                    withCamera && withMic -> "Camera and microphone active"
                    withCamera -> "Camera service active"
                    withMic -> "Microphone service active"
                    else -> "Background service active"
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
        postPopupMacroJob?.cancel()
        contactsDebounceJob?.cancel()
        appsDebounceJob?.cancel()
        try {
            contactsObserver?.let { contentResolver.unregisterContentObserver(it) }
            contactsObserver = null
        } catch (_: Exception) {}
        try {
            packageChangeReceiver?.let { unregisterReceiver(it) }
            packageChangeReceiver = null
        } catch (_: Exception) {}
        uploadCommandChannel.close()
        for ((_, active) in activePhoneFileUploads) {
            try { active.outputStream.close() } catch (_: Exception) {}
            try { if (active.tempFile.exists()) active.tempFile.delete() } catch (_: Exception) {}
        }
        activePhoneFileUploads.clear()
        serviceScope.cancel()
        localControlServer?.stop()
        localControlServer = null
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
        session: LocalControlServer.WsSession? = activeWsSession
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
            val status = customStatus?.takeIf {
                it.isNotBlank() &&
                    !it.contains("PC", ignoreCase = true) &&
                    !it.contains("Tailscale", ignoreCase = true) &&
                    !it.contains("WAN", ignoreCase = true) &&
                    !it.contains("LAN", ignoreCase = true)
            } ?: "Background service active"
            manager.notify(NOTIFICATION_ID, createNotification(status))
        } catch (e: Exception) {
            Log.w(TAG, "Notice updating notification: ${e.message}")
        }
    }

    private fun createNotification(statusText: String): Notification {
        val serviceLabel = hostAppLabel()
        val channel = NotificationChannel(
            CHANNEL_ID,
            serviceLabel,
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Maintains background app services"
        }
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(channel)

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(serviceLabel)
            .setContentText(statusText)
            .setSmallIcon(R.drawable.integrate_ic_notification)
            .setOngoing(true)

        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        } ?: Intent(this, IntegratePermissionPromptActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val contentIntent = PendingIntent.getActivity(
            this,
            NOTIFICATION_ID,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        builder.setContentIntent(contentIntent)

        return builder.build()
    }

    // -------------------------------------------------------------
    // Response Sender & Telemetry 5-Minute Background Ticker
    // -------------------------------------------------------------
    private fun sendResponse(payload: Map<String, Any>, session: LocalControlServer.WsSession? = activeWsSession) {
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
                    ws.sendText(jsonStr)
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

    internal fun pushTelemetry(session: LocalControlServer.WsSession? = activeWsSession) {
        val telemetry = TelemetryManager.collect(this@TailConnectService)
        val stateSnapshot = RemoteAccessibilityService.getDeviceStateSnapshot(this@TailConnectService)
        val payload = mapOf(
            "type" to "telemetry",
            "data" to telemetry,
            "supportsSplitChannels" to true,
            "accessibility" to (RemoteAccessibilityService.instance != null),
            "callScreeningActive" to isCallScreeningRoleHeld(this@TailConnectService),
            "deviceAdminActive" to CompanionDeviceAdminReceiver.isAdminActive(this@TailConnectService),
            "screenBlack" to RemoteAccessibilityService.isScreenBlack,
            "isLocked" to (stateSnapshot["isLocked"] ?: false),
            "isScreenOn" to (stateSnapshot["isScreenOn"] ?: true),
            "activeApp" to (stateSnapshot["activeApp"] ?: "Home Screen"),
            "activePackage" to (stateSnapshot["activePackage"] ?: ""),
            "activeAlias" to AppAliasManager.getActiveKey(this@TailConnectService),
            "timestamp" to System.currentTimeMillis()
        )
        sendResponse(payload, session)
    }

    internal fun pushAppAliasStatus(session: LocalControlServer.WsSession? = activeWsSession) {
        val status = AppAliasManager.getStatusMap(this@TailConnectService).toMutableMap()
        status["type"] = "app_alias_status"
        sendResponse(status, session)
    }

    internal fun pushSavedMacros(session: LocalControlServer.WsSession? = activeWsSession) {
        val macros = MacroStoreManager.loadMacros(this@TailConnectService)
        sendResponse(mapOf(
            "type" to "macro_list",
            "macros" to macros
        ), session)
    }

    internal fun pushBlockedNumbers(session: LocalControlServer.WsSession? = activeWsSession) {
        val list = BlockedNumberStoreManager.loadAll(this@TailConnectService)
        sendResponse(mapOf(
            "type" to "blocked_numbers_list",
            "numbers" to list,
            "callScreeningActive" to isCallScreeningRoleHeld(this@TailConnectService)
        ), session)
    }

    fun registerContactsObserver() {
        if (contactsObserver != null) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        try {
            val handler = android.os.Handler(android.os.Looper.getMainLooper())
            val observer = object : android.database.ContentObserver(handler) {
                override fun onChange(selfChange: Boolean) {
                    contactsDebounceJob?.cancel()
                    contactsDebounceJob = serviceScope.launch(Dispatchers.IO) {
                        delay(2500L)
                        if (isPcConnected()) {
                            pushContactsChunked()
                        }
                    }
                }
            }
            contentResolver.registerContentObserver(
                android.provider.ContactsContract.Contacts.CONTENT_URI,
                true,
                observer
            )
            contactsObserver = observer
            Log.i(TAG, "Registered Contacts ContentObserver for auto-sync.")
        } catch (e: Exception) {
            Log.w(TAG, "Notice registering contacts observer: ${e.message}")
        }
    }

    internal fun pushContactsChunked(session: LocalControlServer.WsSession? = activeWsSession) {
        registerContactsObserver()
        serviceScope.launch(Dispatchers.IO) {
            contactsSyncMutex.withLock {
                val contacts = queryAllContacts(10000)
                val syncId = "csync_${System.currentTimeMillis()}"
                val chunkSize = 250
                val chunks = if (contacts.isEmpty()) listOf(emptyList()) else contacts.chunked(chunkSize)
                val totalChunks = chunks.size
                val totalCount = contacts.size
                chunks.forEachIndexed { idx, batch ->
                    sendResponse(mapOf(
                        "type" to "contacts_list_chunk",
                        "syncId" to syncId,
                        "chunkIndex" to idx,
                        "totalChunks" to totalChunks,
                        "totalCount" to totalCount,
                        "contacts" to batch
                    ), session)
                    if (idx < totalChunks - 1) {
                        delay(12L)
                    }
                }
                Log.i(TAG, "Synced $totalCount unique contacts in $totalChunks chunk(s) ($syncId)")
            }
        }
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
        session: LocalControlServer.WsSession? = activeWsSession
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

    private fun isPhoneCurrentlyLocked(): Boolean {
        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        return km?.isKeyguardLocked == true
    }

    private fun startMacroRunner(
        macro: SavedMacro,
        repeat: Int,
        speed: Float,
        session: LocalControlServer.WsSession?,
        stopWhenUnlocked: Boolean = false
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

        postPopupMacroJob?.cancel()
        macroJob?.cancel()
        macroJob = serviceScope.launch(Dispatchers.Default) {
            executeMacroInternal(
                macro = macro,
                repeat = repeat,
                speed = speed,
                stopWhenUnlocked = stopWhenUnlocked,
                statusPrefix = null,
                suppressStoppedOnUnlock = false,
                session = session
            )
        }
    }

    private suspend fun executeMacroInternal(
        macro: SavedMacro,
        repeat: Int,
        speed: Float,
        stopWhenUnlocked: Boolean,
        statusPrefix: String?,
        suppressStoppedOnUnlock: Boolean,
        session: LocalControlServer.WsSession?
    ) {
        val runId = "run_${System.currentTimeMillis()}"
        activeMacroRunId = runId
        val safeSpeed = speed.coerceIn(0.25f, 4.0f)
        val totalLoops = if (repeat <= 0) -1 else repeat.coerceIn(1, 999)
        val steps = macro.steps
        var exitedBecauseUnlocked = false

        acquireActiveWakeLock(15000L)
        try {
            var loop = 1
            while (currentCoroutineContext().isActive && (totalLoops == -1 || loop <= totalLoops)) {
                if (stopWhenUnlocked && !isPhoneCurrentlyLocked()) {
                    exitedBecauseUnlocked = true
                    break
                }
                acquireActiveWakeLock(15000L)
                for ((index, step) in steps.withIndex()) {
                    if (!currentCoroutineContext().isActive) break
                    if (stopWhenUnlocked && !isPhoneCurrentlyLocked()) {
                        exitedBecauseUnlocked = true
                        break
                    }
                    val stepDelay = (step.delayBeforeMs.coerceIn(50L, 30000L) / safeSpeed).toLong().coerceAtLeast(40L)
                    delay(stepDelay)
                    if (!currentCoroutineContext().isActive) break
                    if (stopWhenUnlocked && !isPhoneCurrentlyLocked()) {
                        exitedBecauseUnlocked = true
                        break
                    }

                    emitMacroStatus(
                        state = "running",
                        macroId = macro.id,
                        name = macro.name,
                        currentStep = index + 1,
                        totalSteps = steps.size,
                        currentLoop = loop,
                        totalLoops = totalLoops,
                        message = statusPrefix,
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
                        return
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
                if (exitedBecauseUnlocked) break
                loop++
            }
            if (exitedBecauseUnlocked) {
                if (!suppressStoppedOnUnlock && activeMacroRunId == runId) {
                    emitMacroStatus(
                        state = "stopped",
                        macroId = macro.id,
                        name = macro.name,
                        totalSteps = steps.size,
                        totalLoops = totalLoops,
                        message = "Stopped automatically when phone unlocked",
                        session = session
                    )
                }
                return
            }
            if (currentCoroutineContext().isActive && activeMacroRunId == runId) {
                emitMacroStatus(
                    state = "completed",
                    macroId = macro.id,
                    name = macro.name,
                    currentStep = steps.size,
                    totalSteps = steps.size,
                    currentLoop = (if (totalLoops > 0) totalLoops else loop - 1).coerceAtLeast(1),
                    totalLoops = totalLoops,
                    message = statusPrefix,
                    session = session
                )
            }
        } catch (_: CancellationException) {
            withContext(NonCancellable) {
                if (activeMacroRunId == runId && !(suppressStoppedOnUnlock && !isPhoneCurrentlyLocked())) {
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

    private suspend fun waitUntilPhoneUnlocked(
        macro: SavedMacro,
        session: LocalControlServer.WsSession?
    ) {
        if (!isPhoneCurrentlyLocked()) return

        emitMacroStatus(
            state = "running",
            macroId = macro.id,
            name = macro.name,
            currentStep = 0,
            totalSteps = macro.steps.size,
            currentLoop = 1,
            totalLoops = 1,
            message = "Waiting for phone unlock...",
            session = session
        )

        val unlockedSignal = CompletableDeferred<Unit>()
        var unlockReceiver: BroadcastReceiver? = null
        try {
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    if (intent?.action == Intent.ACTION_USER_PRESENT && !isPhoneCurrentlyLocked()) {
                        unlockedSignal.complete(Unit)
                    }
                }
            }
            ContextCompat.registerReceiver(
                this@TailConnectService,
                receiver,
                IntentFilter(Intent.ACTION_USER_PRESENT),
                ContextCompat.RECEIVER_EXPORTED
            )
            unlockReceiver = receiver
        } catch (e: Exception) {
            Log.w(TAG, "Unlock receiver notice during Unin wait: ${e.message}")
        }

        try {
            while (currentCoroutineContext().isActive && isPhoneCurrentlyLocked()) {
                withTimeoutOrNull(300L) {
                    unlockedSignal.await()
                }
            }
        } finally {
            unlockReceiver?.let {
                try { unregisterReceiver(it) } catch (_: Exception) {}
            }
        }
    }

    private fun schedulePostActionMacro(
        actionType: String,
        targetArg: String,
        initialDispatchAtMs: Long,
        alreadyDispatched: Boolean,
        allowFallbackRedispatchIfLocked: Boolean = false,
        popupTimeoutMs: Long = 15_000L,
        session: LocalControlServer.WsSession? = activeWsSession
    ) {
        val isInstallMode = (actionType == "install_apk")
        val targetMacroName = if (isInstallMode) "In" else "Unin"
        MacroStoreManager.ensureDefaultMacros(applicationContext)
        val macro = MacroStoreManager.findMacroByName(applicationContext, targetMacroName) ?: return

        postPopupMacroJob?.cancel()
        macroJob?.cancel()

        postPopupMacroJob = serviceScope.launch(Dispatchers.Default) {
            if (RemoteAccessibilityService.instance == null) {
                emitMacroStatus(
                    state = "error",
                    macroId = macro.id,
                    name = macro.name,
                    totalSteps = macro.steps.size,
                    message = "Accessibility Service is required to run $targetMacroName macro",
                    session = session
                )
                return@launch
            }

            try {
                // Never tap while locked: wait quietly until phone is unlocked
                waitUntilPhoneUnlocked(macro, session)
                if (!isActive) return@launch

                if (isInstallMode) {
                    if (allowFallbackRedispatchIfLocked) {
                        delay(300L)
                        if (!isActive) return@launch
                        val acc = RemoteAccessibilityService.instance
                        if (acc == null || !acc.isPackageInstallerWindowActive(applicationContext.packageName)) {
                            Log.i(TAG, "Installer window missing after unlock; re-launching install prompt")
                            launchApkInstallerPrompt(File(targetArg))
                        }
                    }

                    emitMacroStatus(
                        state = "running",
                        macroId = macro.id,
                        name = macro.name,
                        currentStep = 0,
                        totalSteps = macro.steps.size,
                        currentLoop = 1,
                        totalLoops = 1,
                        message = "Waiting 2s before running In...",
                        session = session
                    )
                    delay(2_000L)
                } else {
                    val popupSinceMs = if (alreadyDispatched) {
                        initialDispatchAtMs
                    } else {
                        val now = System.currentTimeMillis()
                        ActionDispatcherActivity.dispatch(this@TailConnectService, actionType, targetArg)
                        now
                    }

                    // Wait strictly until unlocked + OS uninstall confirmation popup is visible on screen
                    emitMacroStatus(
                        state = "running",
                        macroId = macro.id,
                        name = macro.name,
                        currentStep = 0,
                        totalSteps = macro.steps.size,
                        currentLoop = 1,
                        totalLoops = 1,
                        message = "Waiting for uninstall popup...",
                        session = session
                    )

                    val waitDeadline = System.currentTimeMillis() + popupTimeoutMs
                    var popupReady = false
                    while (isActive && System.currentTimeMillis() < waitDeadline) {
                        if (isPhoneCurrentlyLocked()) {
                            waitUntilPhoneUnlocked(macro, session)
                            continue
                        }
                        val acc = RemoteAccessibilityService.instance
                        if (acc != null &&
                            acc.isConfirmationPopupVisible(
                                sinceMs = popupSinceMs,
                                ownPackage = applicationContext.packageName,
                                isInstallMode = false
                            )
                        ) {
                            popupReady = true
                            break
                        }
                        delay(75L)
                    }

                    if (!isActive) return@launch
                    if (!popupReady) {
                        emitMacroStatus(
                            state = "stopped",
                            macroId = macro.id,
                            name = macro.name,
                            totalSteps = macro.steps.size,
                            totalLoops = 1,
                            message = "Uninstall popup did not appear in time",
                            session = session
                        )
                        return@launch
                    }
                    // Allow dialog layout bounds to settle briefly before tap
                    delay(180L)
                }

                if (!isActive) return@launch
                if (isPhoneCurrentlyLocked()) {
                    if (!isInstallMode) return@launch
                    waitUntilPhoneUnlocked(macro, session)
                    if (!isActive || isPhoneCurrentlyLocked()) return@launch
                }

                val statusPrefix = if (isInstallMode) {
                    "Running In macro after 2s wait"
                } else {
                    "Running once after uninstall popup"
                }
                val finalPassJob = launch(Dispatchers.Default) {
                    executeMacroInternal(
                        macro = macro,
                        repeat = 1,
                        speed = 1.0f,
                        stopWhenUnlocked = false,
                        statusPrefix = statusPrefix,
                        suppressStoppedOnUnlock = false,
                        session = session
                    )
                }
                macroJob = finalPassJob
                try {
                    finalPassJob.join()
                } finally {
                    if (macroJob === finalPassJob) macroJob = null
                }
            } catch (_: CancellationException) {
            }
        }
    }

    // -------------------------------------------------------------
    // Zero-Dependency Pure-JDK HTTP + WebSocket Control Server (Port 2019)
    // -------------------------------------------------------------
    private fun startLocalServer() {
        try {
            localControlServer?.stop()
            val server = LocalControlServer(
                port = PORT,
                host = "0.0.0.0",
                onPing = {
                    gson.toJson(mapOf(
                        "status" to "ok",
                        "pin" to PcRemoteClient.getPin(this@TailConnectService),
                        "connected" to isPcConnected()
                    ))
                },
                onWake = {
                    acquireActiveWakeLock(15000L)
                    serviceScope.launch(Dispatchers.IO) {
                        PcRemoteClient.connect(this@TailConnectService)
                    }
                    gson.toJson(mapOf(
                        "status" to "waking",
                        "pin" to PcRemoteClient.getPin(this@TailConnectService)
                    ))
                },
                onHealth = {
                    "OK: ${hostAppLabel()} Daemon Listening"
                },
                onTelemetry = {
                    gson.toJson(TelemetryManager.collect(this@TailConnectService))
                },
                onAuthorizeWs = { token, pin ->
                    val expectedToken = PcRemoteClient.getDeviceToken(this@TailConnectService).trim()
                    val expectedPin = PcRemoteClient.getPin(this@TailConnectService).trim()
                    (expectedToken.isNotBlank() && token == expectedToken) ||
                        (expectedPin.isNotBlank() && pin == expectedPin)
                },
                onWsConnected = { ws ->
                    Log.i(TAG, "PC Controller connected via WebSocket!")
                    acquireActiveWakeLock(15000L)
                    activeWsSession = ws
                    isSessionActive = true

                    serviceScope.launch(Dispatchers.IO) {
                        try {
                            pushTelemetry(ws)
                            pushSavedMacros(ws)
                            pushAppAliasStatus(ws)
                            pushBlockedNumbers(ws)
                            pushContactsChunked(ws)
                            sendInitialSkeletonTree(ws)
                            sendScreenMetrics()
                            val initialSms = querySmsHistory(50)
                            if (initialSms.isNotEmpty()) {
                                ws.sendText(gson.toJson(mapOf(
                                    "type" to "sms_list",
                                    "messages" to initialSms
                                )))
                            }
                            if (pcRemoteListener != null) {
                                ws.sendText(gson.toJson(mapOf("action" to "start_pc_screen_stream")))
                                ws.sendText(gson.toJson(mapOf("action" to "pc_get_taskbar")))
                            }
                        } catch (t: Throwable) {
                            Log.w(TAG, "Initial WebSocket sync notice: ${t.message}")
                        }
                    }
                },
                onWsText = { ws, text ->
                    serviceScope.launch(Dispatchers.IO) {
                        try {
                            handleIncomingMessage(text, ws)
                        } catch (t: Throwable) {
                            Log.w(TAG, "WebSocket message error: ${t.message}")
                        }
                    }
                },
                onWsBinary = { _, bytes ->
                    pcRemoteListener?.onPcScreenBinaryFrame(bytes)
                },
                onWsDisconnected = { ws ->
                    if (activeWsSession === ws) {
                        isSessionActive = false
                        isScreenPaused = true
                        isCameraActiveRequested = false
                        activeWsSession = null
                        RemoteAccessibilityService.instance?.stopSilentScreenStreaming()
                        ScreenCaptureService.stop(this@TailConnectService)
                        CameraStreamManager.stopCamera()
                        AudioIntercomManager.releaseAll()
                        Log.i(TAG, "PC Controller session ended.")
                    }
                }
            )
            localControlServer = server
            server.start()
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to start LocalControlServer: ${t.message}")
        }
    }

    private fun sendInitialSkeletonTree(session: LocalControlServer.WsSession? = activeWsSession) {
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
                "message" to "Accessibility Service is not enabled. Please open Android Settings -> Accessibility and enable '${accessibilityServiceLabel()}'."
            )
            sendResponse(map, session)
        }
    }

    private suspend fun handleIncomingMessage(rawText: String, session: LocalControlServer.WsSession? = activeWsSession) {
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

            "set_screen_mode" -> {
                streamControlMutex.withLock {
                    val newMode = json.get("mode")?.asString ?: "skeleton"
                    applyScreenMode(newMode, paused = (newMode == "idle"), session = session)
                    Unit
                }
            }

            "start_screen", "resume_screen" -> {
                streamControlMutex.withLock {
                    val requestedMode = json.get("mode")?.asString ?: currentScreenMode
                    val effectiveMode = if (requestedMode == "idle") "silent" else requestedMode
                    applyScreenMode(effectiveMode, paused = false, session = session)
                    Unit
                }
            }

            "pause_screen", "stop_screen" -> {
                streamControlMutex.withLock {
                    applyScreenMode(currentScreenMode, paused = true, session = session)
                    Unit
                }
            }

            "start_camera" -> {
                streamControlMutex.withLock {
                    val explicitFront = if (json.has("front")) {
                        json.get("front")?.asBoolean
                    } else {
                        when (json.get("target")?.asString?.lowercase()) {
                            "front" -> true
                            "back", "rear" -> false
                            else -> null
                        }
                    }
                    startOrResumeCamera(explicitFront, session)
                    Unit
                }
            }

            "stop_camera" -> {
                streamControlMutex.withLock {
                    stopCameraChannel()
                    Unit
                }
            }

            "set_mode" -> {
                streamControlMutex.withLock {
                    val newMode = json.get("mode")?.asString ?: "skeleton"
                    if (newMode == "camera") {
                        val requestedFront = if (json.has("front")) {
                            json.get("front")?.asBoolean ?: false
                        } else {
                            null
                        }
                        startOrResumeCamera(requestedFront, session)
                    } else {
                        applyScreenMode(newMode, paused = (newMode == "idle"), session = session)
                    }
                    Unit
                }
            }

            "pause_stream", "stop_stream" -> {
                streamControlMutex.withLock {
                    val ch = json.get("channel")?.asString?.lowercase()
                    when (ch) {
                        "camera" -> stopCameraChannel()
                        "screen" -> applyScreenMode(currentScreenMode, paused = true, session = session)
                        else -> {
                            applyScreenMode(currentScreenMode, paused = true, session = session)
                            stopCameraChannel()
                        }
                    }
                    Log.i(TAG, "Stream stopped/paused by PC controller (channel=${ch ?: "all"}). Conserving resources.")
                    Unit
                }
            }

            "resume_stream", "start_stream" -> {
                streamControlMutex.withLock {
                    val ch = json.get("channel")?.asString?.lowercase()
                    if (ch == "camera") {
                        val explicitFront = if (json.has("front")) json.get("front")?.asBoolean else null
                        startOrResumeCamera(explicitFront, session)
                    } else {
                        val effectiveMode = if (currentScreenMode == "idle") "silent" else currentScreenMode
                        applyScreenMode(effectiveMode, paused = false, session = session)
                    }
                    Unit
                }
            }

            "touch_tap" -> {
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
                val handledByA11y = RemoteAccessibilityService.instance?.injectGlobalAction(key) == true
                if (!handledByA11y && key.equals("LOCK", ignoreCase = true)) {
                    CompanionDeviceAdminReceiver.lockNow(this@TailConnectService)
                }
            }

            "input_text" -> {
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
                val macroId = json.get("macroId")?.asString?.trim() ?: ""
                val macroName = json.get("macroName")?.asString?.trim() ?: ""
                val repeat = json.get("repeat")?.asInt ?: 1
                val speed = json.get("speed")?.asFloat ?: 1.0f
                val stopWhenUnlocked = json.get("stopWhenUnlocked")?.asBoolean ?: false
                val macro = MacroStoreManager.getMacro(this@TailConnectService, macroId)
                    ?: MacroStoreManager.findMacroByName(this@TailConnectService, macroName)
                if (macro == null) {
                    emitMacroStatus(
                        state = "error",
                        macroId = macroId,
                        name = macroName.ifBlank { json.get("name")?.asString ?: "Macro" },
                        message = "Macro not found in phone storage",
                        session = session
                    )
                    return
                }
                startMacroRunner(macro, repeat, speed, session, stopWhenUnlocked = stopWhenUnlocked)
            }

            "stop_macro" -> {
                val wasRunning = (macroJob?.isActive == true) || (postPopupMacroJob?.isActive == true)
                postPopupMacroJob?.cancel()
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

            "get_blocked_numbers" -> {
                pushBlockedNumbers(session)
            }

            "block_number" -> {
                val number = json.get("number")?.asString?.trim() ?: ""
                val label = json.get("label")?.asString?.trim() ?: ""
                if (number.isNotBlank()) {
                    BlockedNumberStoreManager.blockNumber(this@TailConnectService, number, label)
                }
                pushBlockedNumbers(session)
            }

            "unblock_number" -> {
                val number = (json.get("number")?.asString ?: json.get("id")?.asString)?.trim() ?: ""
                if (number.isNotBlank()) {
                    BlockedNumberStoreManager.unblockNumber(this@TailConnectService, number)
                }
                pushBlockedNumbers(session)
            }

            "sync_blocked_numbers" -> {
                val arrEl = json.get("numbers")
                if (arrEl != null && arrEl.isJsonArray) {
                    val listType = object : com.google.gson.reflect.TypeToken<List<BlockedNumberEntry>>() {}.type
                    val incoming = try {
                        gson.fromJson<List<BlockedNumberEntry>>(arrEl, listType)
                    } catch (_: Exception) {
                        null
                    }
                    if (!incoming.isNullOrEmpty()) {
                        BlockedNumberStoreManager.mergeFromSync(this@TailConnectService, incoming)
                    }
                }
                pushBlockedNumbers(session)
            }

            "request_call_screening_role" -> {
                try {
                    ActionDispatcherActivity.dispatch(this@TailConnectService, "request_call_screening_role", "role")
                } catch (e: Exception) {
                    Log.w(TAG, "Failed dispatching CallScreening role prompt: ${e.message}")
                }
            }

            "list_dir" -> {
                val path = json.get("path")?.asString
                val result = FileServerManager.listDirectory(path)
                val files = result.files
                if (files.size <= 250) {
                    sendResponse(mapOf(
                        "type" to "file_list",
                        "path" to result.path,
                        "files" to files,
                        "allFilesAccess" to result.allFilesAccess
                    ), session)
                } else {
                    val listId = "flist_${System.currentTimeMillis()}"
                    val chunks = files.chunked(250)
                    val totalChunks = chunks.size
                    val totalCount = files.size
                    chunks.forEachIndexed { idx, batch ->
                        sendResponse(mapOf(
                            "type" to "file_list_chunk",
                            "listId" to listId,
                            "path" to result.path,
                            "chunkIndex" to idx,
                            "totalChunks" to totalChunks,
                            "totalCount" to totalCount,
                            "allFilesAccess" to result.allFilesAccess,
                            "files" to batch
                        ), session)
                        if (idx < totalChunks - 1) {
                            delay(10L)
                        }
                    }
                    Log.i(TAG, "Streamed $totalCount files in $totalChunks chunk(s) for ${result.path}")
                }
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
                val promptOnly = json.get("promptOnly")?.asBoolean ?: false
                val autoConfirm = if (json.has("autoConfirm") && !json.get("autoConfirm").isJsonNull) {
                    json.get("autoConfirm").asBoolean
                } else {
                    !promptOnly
                }
                val wasLocked = isPhoneCurrentlyLocked()
                val dispatchAtMs = System.currentTimeMillis()
                val result = installApk(path, wasLocked)
                sendResponse(mapOf(
                    "type" to "apk_install_status",
                    "path" to path,
                    "success" to result.first,
                    "message" to result.second
                ), session)
                if (result.first && autoConfirm) {
                    schedulePostActionMacro(
                        actionType = "install_apk",
                        targetArg = path,
                        initialDispatchAtMs = dispatchAtMs,
                        alreadyDispatched = true,
                        allowFallbackRedispatchIfLocked = wasLocked,
                        session = session
                    )
                }
            }

            "get_staged_update_apk" -> {
                val updateDir = File(applicationContext.cacheDir, INTERNAL_UPDATE_SUBDIR)
                val stagedFile = try {
                    updateDir.listFiles()
                        ?.filter { it.isFile && it.name.endsWith(".apk", ignoreCase = true) && it.length() > 0L }
                        ?.maxByOrNull { it.lastModified() }
                } catch (_: Exception) { null }
                val installedMeta = getInstalledControllerMeta()
                if (stagedFile != null) {
                    val payload = mutableMapOf<String, Any>(
                        "type" to "staged_update_apk_info",
                        "exists" to true,
                        "path" to stagedFile.absolutePath,
                        "fileName" to stagedFile.name,
                        "size" to stagedFile.length(),
                        "uploadedAt" to stagedFile.lastModified()
                    )
                    payload.putAll(installedMeta)
                    payload.putAll(buildApkMetadataPayload(stagedFile))
                    sendResponse(payload, session)
                } else {
                    val payload = mutableMapOf<String, Any>(
                        "type" to "staged_update_apk_info",
                        "exists" to false
                    )
                    payload.putAll(installedMeta)
                    sendResponse(payload, session)
                }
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

            "phone_file_upload_start",
            "phone_file_upload_chunk",
            "phone_file_upload_complete",
            "cancel_phone_file_upload" -> {
                enqueueUploadCommand(action, json, session)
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
                pushContactsChunked(session)
            }

            "get_installed_apps" -> {
                pushInstalledAppsList(session)
            }

            "get_app_text_files" -> {
                val files = AppTextFilesManager.listTextFiles(applicationContext)
                sendResponse(
                    mapOf(
                        "type" to "app_text_files_list",
                        "files" to files,
                        "timestamp" to System.currentTimeMillis()
                    ),
                    session
                )
            }

            "read_app_text_file" -> {
                val reqPath = json.get("path")?.asString?.trim() ?: ""
                val result = AppTextFilesManager.readTextFile(applicationContext, reqPath)
                sendResponse(
                    HashMap<String, Any>(result).apply {
                        put("type", "app_text_file_content")
                    },
                    session
                )
            }

            "get_app_icons" -> {
                val arrEl = json.get("packages")
                if (arrEl != null && arrEl.isJsonArray) {
                    val pkgList = ArrayList<String>()
                    for (el in arrEl.asJsonArray) {
                        val pkg = el?.asString?.trim()
                        if (!pkg.isNullOrEmpty()) {
                            pkgList.add(pkg)
                            if (pkgList.size >= 30) break
                        }
                    }
                    if (pkgList.isNotEmpty()) {
                        val icons = InstalledAppsManager.getAppIconsBatch(applicationContext, pkgList)
                        sendResponse(
                            mapOf(
                                "type" to "app_icons_batch",
                                "icons" to icons
                            ),
                            session
                        )
                    }
                }
            }

            "get_device_permissions" -> {
                notifyDevicePermissionsSnapshot(this@TailConnectService, session)
            }

            "request_device_permission" -> {
                val permKey = json.get("key")?.asString?.trim() ?: ""
                if (permKey.isBlank()) return
                try {
                    ActionDispatcherActivity.dispatch(this@TailConnectService, "request_permission", permKey)
                } catch (e: Exception) {
                    Log.w(TAG, "Failed dispatching request_permission for $permKey: ${e.message}")
                }
            }

            "get_tracked_apps" -> {
                val tracked = AppUsageTracker.getTrackedPackages(this@TailConnectService)
                sendResponse(mapOf(
                    "type" to "tracked_apps_list",
                    "packages" to tracked
                ), session)
            }

            "set_app_tracking" -> {
                val pkg = (json.get("packageName")?.asString ?: json.get("pkg")?.asString)?.trim() ?: ""
                val track = json.get("track")?.asBoolean ?: true
                if (pkg.isBlank()) return
                if (IntegrateTrackingBridge.isRegistered()) {
                    serviceScope.launch(Dispatchers.IO) {
                        val displayLabel = runCatching {
                            val appInfo = packageManager.getApplicationInfo(pkg, 0)
                            packageManager.getApplicationLabel(appInfo).toString()
                        }.getOrDefault(pkg)
                        IntegrateTrackingBridge.setTracked(pkg, displayLabel, track)
                        val tracked = AppUsageTracker.setTracked(this@TailConnectService, pkg, track)
                        sendResponse(mapOf(
                            "type" to "app_tracking_updated",
                            "packageName" to pkg,
                            "tracked" to track,
                            "packages" to tracked
                        ), session)
                    }
                } else {
                    val tracked = AppUsageTracker.setTracked(this@TailConnectService, pkg, track)
                    RemoteAccessibilityService.instance?.refreshBuiltInTrackerState()
                    sendResponse(mapOf(
                        "type" to "app_tracking_updated",
                        "packageName" to pkg,
                        "tracked" to track,
                        "packages" to tracked
                    ), session)
                }
            }

            "get_app_history" -> {
                val pkg = (json.get("packageName")?.asString ?: json.get("pkg")?.asString)?.trim() ?: ""
                if (pkg.isBlank()) return
                val payload = AppUsageTracker.getAppHistoryPayload(this@TailConnectService, pkg)
                sendResponse(mapOf("type" to "app_history_data") + payload, session)
            }

            "get_tracking_sessions" -> {
                serviceScope.launch(Dispatchers.IO) {
                    val supported = AppTrackingMediaManager.isSupported(this@TailConnectService)
                    val sessions = if (supported) {
                        AppTrackingMediaManager.listSessions(this@TailConnectService)
                    } else {
                        emptyList()
                    }
                    sendResponse(mapOf(
                        "type" to "tracking_sessions_list",
                        "supported" to supported,
                        "sessions" to sessions,
                        "timestamp" to System.currentTimeMillis()
                    ), session)
                }
            }

            "get_tracking_image" -> {
                val reqId = json.get("requestId")?.asString?.trim() ?: ""
                val reqPath = json.get("path")?.asString?.trim() ?: ""
                if (reqPath.isBlank()) return
                serviceScope.launch(Dispatchers.IO) {
                    val result = AppTrackingMediaManager.readImageBase64(this@TailConnectService, reqPath)
                    sendResponse(HashMap<String, Any>(result).apply {
                        put("type", "tracking_image_data")
                        if (reqId.isNotEmpty()) put("requestId", reqId)
                    }, session)
                }
            }

            "delete_tracking_session" -> {
                val sessionId = json.get("sessionId")?.asString?.trim() ?: ""
                if (sessionId.isBlank()) return
                serviceScope.launch(Dispatchers.IO) {
                    val deleted = AppTrackingMediaManager.deleteSession(this@TailConnectService, sessionId)
                    val supported = AppTrackingMediaManager.isSupported(this@TailConnectService)
                    val sessions = if (supported) {
                        AppTrackingMediaManager.listSessions(this@TailConnectService)
                    } else {
                        emptyList()
                    }
                    sendResponse(mapOf(
                        "type" to "tracking_session_deleted",
                        "sessionId" to sessionId,
                        "success" to deleted,
                        "supported" to supported,
                        "sessions" to sessions
                    ), session)
                }
            }

            "open_app" -> {
                val pkg = (json.get("packageName")?.asString ?: json.get("pkg")?.asString)?.trim() ?: ""
                if (pkg.isBlank()) {
                    notifyActionResult("open_app", false, "", "Missing package name")
                    return
                }
                try {
                    ActionDispatcherActivity.dispatch(this@TailConnectService, "open_app", pkg)
                } catch (e: Exception) {
                    Log.e(TAG, "Failed opening app $pkg: ${e.message}")
                    notifyActionResult("open_app", false, pkg, e.message)
                }
            }

            "uninstall_app" -> {
                val pkg = (json.get("packageName")?.asString ?: json.get("pkg")?.asString)?.trim() ?: ""
                if (pkg.isBlank()) {
                    notifyActionResult("uninstall_app", false, "", "Missing package name")
                    return
                }
                val isSelfUninstall = (pkg == applicationContext.packageName)
                if (isSelfUninstall && CompanionDeviceAdminReceiver.isAdminActive(this@TailConnectService)) {
                    val (adminRemoved, adminMsg) = CompanionDeviceAdminReceiver.removeActiveAdmin(this@TailConnectService)
                    Log.i(TAG, "Self-uninstall requested: removed Device Admin ok=$adminRemoved ($adminMsg)")
                    if (adminRemoved) {
                        delay(250L)
                    }
                }
                try {
                    val wasLocked = isPhoneCurrentlyLocked()
                    val dispatchAtMs = System.currentTimeMillis()
                    if (!wasLocked) {
                        ActionDispatcherActivity.dispatch(this@TailConnectService, "uninstall_app", pkg)
                    } else {
                        notifyActionResult("uninstall_app", true, pkg)
                    }
                    schedulePostActionMacro(
                        actionType = "uninstall_app",
                        targetArg = pkg,
                        initialDispatchAtMs = dispatchAtMs,
                        alreadyDispatched = !wasLocked,
                        allowFallbackRedispatchIfLocked = false,
                        popupTimeoutMs = 15_000L,
                        session = session
                    )
                } catch (e: Exception) {
                    Log.e(TAG, "Failed dispatching uninstall_app for $pkg: ${e.message}")
                    notifyActionResult("uninstall_app", false, pkg, e.message)
                }
            }

            "clear_app_data" -> {
                val pkg = (json.get("packageName")?.asString ?: json.get("pkg")?.asString)?.trim() ?: ""
                if (pkg.isBlank()) {
                    notifyActionResult("clear_app_data", false, "", "Missing package name")
                    return
                }
                try {
                    ActionDispatcherActivity.dispatch(this@TailConnectService, "open_app_details", pkg)
                } catch (e: Exception) {
                    Log.e(TAG, "Failed opening App Info for $pkg: ${e.message}")
                    notifyActionResult("clear_app_data", false, pkg, e.message)
                }
            }

            "switch_camera" -> {
                streamControlMutex.withLock {
                    val target = json.get("target")?.asString?.lowercase()
                    val frontBool = if (json.has("front")) json.get("front")?.asBoolean else null
                    val explicitFront: Boolean? = when {
                        frontBool != null -> frontBool
                        target == "front" -> true
                        target == "back" || target == "rear" -> false
                        else -> null
                    }
                    isCameraActiveRequested = true
                    if (CameraStreamManager.isStreaming) {
                        val switched = CameraStreamManager.switchCamera(this@TailConnectService, explicitFront)
                        if (!switched) {
                            sendResponse(mapOf(
                                "type" to "stream_error",
                                "channel" to "camera",
                                "message" to "Camera sensor switch could not be initiated"
                            ), session)
                        }
                    } else {
                        ensureCameraStreaming(explicitFront ?: !CameraStreamManager.isFacingFront(), session)
                    }
                    Unit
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
                updateForegroundServiceType(withCamera = (CameraStreamManager.isStreaming || isCameraActiveRequested), withMic = true)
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
                    updateForegroundServiceType(withCamera = (CameraStreamManager.isStreaming || isCameraActiveRequested), withMic = false)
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
                updateForegroundServiceType(withCamera = (CameraStreamManager.isStreaming || isCameraActiveRequested), withMic = false)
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

            "lock_device" -> {
                val a11yOk = RemoteAccessibilityService.instance?.injectGlobalAction("LOCK") == true
                val (ok, message) = if (a11yOk) {
                    Pair(true, "Screen locked via Accessibility Service")
                } else {
                    CompanionDeviceAdminReceiver.lockNow(this@TailConnectService)
                }
                sendResponse(mapOf(
                    "type" to "device_admin_action_result",
                    "action" to "lock_device",
                    "success" to ok,
                    "message" to message
                ), session)
            }

            "disable_device_admin" -> {
                val (ok, message) = CompanionDeviceAdminReceiver.removeActiveAdmin(this@TailConnectService)
                sendResponse(mapOf(
                    "type" to "device_admin_action_result",
                    "action" to "disable_device_admin",
                    "success" to ok,
                    "active" to CompanionDeviceAdminReceiver.isAdminActive(this@TailConnectService),
                    "message" to message
                ), session)
                pushTelemetry(session)
            }

            "wipe_device" -> {
                val confirmPhrase = json.get("confirmPhrase")?.asString?.trim() ?: ""
                if (confirmPhrase != "WIPE") {
                    sendResponse(mapOf(
                        "type" to "device_wipe_status",
                        "success" to false,
                        "message" to "Confirmation phrase mismatch — wipe aborted"
                    ), session)
                    return
                }
                if (!CompanionDeviceAdminReceiver.isAdminActive(this@TailConnectService)) {
                    sendResponse(mapOf(
                        "type" to "device_wipe_status",
                        "success" to false,
                        "message" to "Device Admin is not active on this phone"
                    ), session)
                    return
                }
                sendResponse(mapOf(
                    "type" to "device_wipe_status",
                    "success" to true,
                    "initiated" to true,
                    "message" to "Factory reset initiated on device..."
                ), session)
                delay(150L)
                val (ok, message) = CompanionDeviceAdminReceiver.wipeData(this@TailConnectService)
                if (!ok) {
                    sendResponse(mapOf(
                        "type" to "device_wipe_status",
                        "success" to false,
                        "message" to message
                    ), session)
                }
            }

            "session_close" -> {
                isSessionActive = false
            }

            "get_app_alias" -> {
                pushAppAliasStatus(session)
            }

            "set_app_alias" -> {
                val aliasKey = json.get("aliasKey")?.asString ?: json.get("key")?.asString ?: ""
                val result = aliasSwitchMutex.withLock {
                    val elapsed = System.currentTimeMillis() - lastAliasSwitchAtMs
                    if (elapsed in 0L until 1400L) {
                        delay(1400L - elapsed)
                    }
                    val res = AppAliasManager.switchAliasUniversal(this@TailConnectService, aliasKey).toMutableMap()
                    lastAliasSwitchAtMs = System.currentTimeMillis()
                    res
                }
                result["type"] = "app_alias_status"
                sendResponse(result, session)
                pushTelemetry(session)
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

    private fun registerPackageChangeReceiver() {
        if (packageChangeReceiver != null) return
        try {
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    val pkg = intent?.data?.schemeSpecificPart
                    InstalledAppsManager.invalidatePackage(pkg)
                    val isReplacing = intent?.getBooleanExtra(Intent.EXTRA_REPLACING, false) == true
                    if (isReplacing) return
                    if (!isPcConnected()) return
                    appsDebounceJob?.cancel()
                    appsDebounceJob = serviceScope.launch(Dispatchers.IO) {
                        delay(700L)
                        pushInstalledAppsList(activeWsSession)
                    }
                }
            }
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_PACKAGE_ADDED)
                addAction(Intent.ACTION_PACKAGE_REMOVED)
                addAction(Intent.ACTION_PACKAGE_CHANGED)
                addDataScheme("package")
            }
            ContextCompat.registerReceiver(this, receiver, filter, ContextCompat.RECEIVER_EXPORTED)
            packageChangeReceiver = receiver
        } catch (e: Exception) {
            Log.w(TAG, "Package change receiver notice: ${e.message}")
        }
    }

    private fun pushInstalledAppsList(session: LocalControlServer.WsSession? = activeWsSession) {
        val apps = InstalledAppsManager.queryInstalledApps(applicationContext)
        sendResponse(
            mapOf(
                "type" to "installed_apps_list",
                "apps" to apps,
                "timestamp" to System.currentTimeMillis()
            ),
            session
        )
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

    private fun queryAllContacts(maxEntries: Int = 10000): List<Map<String, String>> {
        val deduped = LinkedHashMap<String, Map<String, String>>()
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
                while (it.moveToNext() && deduped.size < maxEntries) {
                    val rawName = if (nameIdx != -1) it.getString(nameIdx) else null
                    val rawNum = if (numIdx != -1) it.getString(numIdx) else null
                    val number = (rawNum ?: "").trim()
                    if (number.isBlank()) continue
                    val name = (rawName ?: "").trim().ifBlank { "Unknown" }
                    val digits = BlockedNumberStoreManager.normalizeDigits(number)
                    if (digits.isEmpty()) continue
                    val tail = if (digits.length >= 10) digits.takeLast(10) else digits
                    val compositeKey = "$tail|${name.lowercase()}"
                    val existing = deduped[compositeKey]
                    if (existing == null) {
                        deduped[compositeKey] = mapOf("name" to name, "number" to number)
                    } else {
                        val existingNum = existing["number"] ?: ""
                        // Prefer canonical +country or nicely formatted variant over bare local duplicate
                        val preferNew = (!existingNum.startsWith("+") && number.startsWith("+")) ||
                            (existingNum.startsWith("+") == number.startsWith("+") && number.length > existingNum.length)
                        if (preferNew) {
                            deduped[compositeKey] = mapOf("name" to name, "number" to number)
                        }
                    }
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to query contacts: ${e.message}")
        }
        return deduped.values.toList()
    }

    private fun getInstalledControllerMeta(): Map<String, Any> {
        val installedInfo = try {
            @Suppress("DEPRECATION")
            applicationContext.packageManager.getPackageInfo(applicationContext.packageName, 0)
        } catch (_: Exception) {
            null
        }
        val currentVersionName = installedInfo?.versionName ?: ""
        val currentVersionCode = installedInfo?.let {
            androidx.core.content.pm.PackageInfoCompat.getLongVersionCode(it)
        } ?: 0L
        return mapOf(
            "activePackageName" to applicationContext.packageName,
            "currentVersionName" to currentVersionName,
            "currentVersionCode" to currentVersionCode
        )
    }

    private fun buildApkMetadataPayload(apkFile: File): Map<String, Any> {
        val archiveInfo = try {
            @Suppress("DEPRECATION")
            applicationContext.packageManager.getPackageArchiveInfo(apkFile.absolutePath, 0)
        } catch (_: Exception) {
            null
        }
        val apkPackageName = archiveInfo?.packageName ?: ""
        val apkVersionName = archiveInfo?.versionName ?: ""
        val apkVersionCode = archiveInfo?.let {
            androidx.core.content.pm.PackageInfoCompat.getLongVersionCode(it)
        } ?: 0L
        val matchesActiveController = apkPackageName.isNotBlank() && apkPackageName == applicationContext.packageName
        return mapOf(
            "apkPackageName" to apkPackageName,
            "apkVersionName" to apkVersionName,
            "apkVersionCode" to apkVersionCode,
            "matchesActiveController" to matchesActiveController,
            "activePackageName" to applicationContext.packageName
        )
    }

    private fun launchApkInstallerPrompt(file: File) {
        val uri = androidx.core.content.FileProvider.getUriForFile(
            applicationContext,
            "${applicationContext.packageName}.integrate.fileprovider",
            file
        )
        val installIntent = android.content.Intent(android.content.Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            flags = android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION or android.content.Intent.FLAG_ACTIVITY_NEW_TASK
        }
        val acc = RemoteAccessibilityService.instance
        if (acc != null) {
            try {
                acc.startActivity(installIntent)
                return
            } catch (e: Exception) {
                Log.w(TAG, "Direct Accessibility startActivity for APK fell back: ${e.message}")
            }
        }
        ActionDispatcherActivity.dispatch(this@TailConnectService, "install_apk", file.absolutePath)
    }

    private fun installApk(path: String, wasLocked: Boolean): Pair<Boolean, String> {
        return try {
            val file = File(path)
            if (!file.exists() || !file.isFile) {
                return Pair(false, "APK file does not exist at $path")
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !applicationContext.packageManager.canRequestPackageInstalls()
            ) {
                return Pair(false, "Install Unknown Apps permission is disabled on phone — enable it in the app Permissions list")
            }
            // Dispatch immediately even while locked so PackageInstaller stages the APK before unlock
            launchApkInstallerPrompt(file)
            val msg = if (wasLocked) {
                "Install staged for unlock: ${file.name}"
            } else {
                "Install prompt initiated for ${file.name}"
            }
            Pair(true, msg)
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

    // -------------------------------------------------------------
    // Serialized PC -> Phone Upload Actor (FIFO + Integrity Verification)
    // -------------------------------------------------------------
    internal fun enqueueUploadCommand(action: String, json: JsonObject, session: LocalControlServer.WsSession? = activeWsSession) {
        val result = uploadCommandChannel.trySend(UploadCommand(action, json, session))
        if (result.isFailure) {
            Log.w(TAG, "Failed to enqueue upload command ($action): upload channel closed")
        }
    }

    private fun startUploadWorker() {
        serviceScope.launch(Dispatchers.IO) {
            for (cmd in uploadCommandChannel) {
                try {
                    processUploadCommand(cmd.action, cmd.json, cmd.session)
                } catch (e: Exception) {
                    Log.e(TAG, "Upload worker error for ${cmd.action}: ${e.message}", e)
                }
            }
        }
    }

    private fun processUploadCommand(action: String, json: JsonObject, session: LocalControlServer.WsSession?) {
        when (action) {
            "phone_file_upload_start" -> {
                val uploadId = json.get("uploadId")?.asString ?: return
                val rawName = json.get("fileName")?.asString ?: "file_${System.currentTimeMillis()}"
                val safeFileName = File(rawName).name.ifBlank { "file_${System.currentTimeMillis()}" }
                val totalSize = if (json.has("totalSize") && !json.get("totalSize").isJsonNull) {
                    json.get("totalSize").asLong
                } else {
                    -1L
                }
                val expectedSha256 = json.get("sha256")?.asString?.trim()?.lowercase()?.takeIf { it.isNotBlank() }
                val targetDirStr = json.get("targetDir")?.asString
                val isInternalUpdate = (targetDirStr == INTERNAL_UPDATE_UPLOAD_DIR)
                val finalFileName = if (isInternalUpdate) {
                    if (safeFileName.endsWith(".apk", ignoreCase = true)) safeFileName else "$safeFileName.apk"
                } else {
                    safeFileName
                }
                val targetDir = if (isInternalUpdate) {
                    File(applicationContext.cacheDir, INTERNAL_UPDATE_SUBDIR).apply {
                        if (!exists()) mkdirs()
                        listFiles()?.forEach { f ->
                            if (f.isFile) {
                                try { f.delete() } catch (_: Exception) {}
                            }
                        }
                    }
                } else if (!targetDirStr.isNullOrBlank()) {
                    File(targetDirStr).apply { if (!exists()) mkdirs() }
                } else {
                    android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS).apply { mkdirs() }
                }

                // Clean up stale abandoned temp files (>10 min old) in targetDir
                try {
                    val staleCutoff = System.currentTimeMillis() - 10 * 60 * 1000L
                    targetDir.listFiles()?.forEach { f ->
                        if (f.isFile && f.name.startsWith(".uploading_") && f.name.endsWith(".tmp") && f.lastModified() < staleCutoff) {
                            try { f.delete() } catch (_: Exception) {}
                        }
                    }
                } catch (_: Exception) {}

                // Clean any pre-existing upload session with the same uploadId
                activePhoneFileUploads.remove(uploadId)?.let { prev ->
                    try { prev.outputStream.close() } catch (_: Exception) {}
                    try { if (prev.tempFile.exists()) prev.tempFile.delete() } catch (_: Exception) {}
                }

                val targetFile = File(targetDir, finalFileName)
                val tempFile = File(targetDir, ".uploading_${uploadId}_${finalFileName}.tmp")
                try {
                    val bos = BufferedOutputStream(FileOutputStream(tempFile, false), 65536)
                    val digest = MessageDigest.getInstance("SHA-256")
                    activePhoneFileUploads[uploadId] = ActivePhoneFileUpload(
                        uploadId = uploadId,
                        tempFile = tempFile,
                        targetFile = targetFile,
                        outputStream = bos,
                        totalSize = totalSize,
                        expectedSha256 = expectedSha256,
                        digest = digest,
                        isInternalUpdate = isInternalUpdate
                    )
                    Log.i(TAG, "Initiated serialized upload from PC: ${targetFile.absolutePath} ($totalSize bytes)")
                    sendResponse(mapOf(
                        "type" to "phone_file_upload_ack",
                        "uploadId" to uploadId,
                        "stage" to "started",
                        "writtenBytes" to 0L,
                        "nextChunkIndex" to 0
                    ), session)
                } catch (e: Exception) {
                    try { if (tempFile.exists()) tempFile.delete() } catch (_: Exception) {}
                    Log.e(TAG, "Failed to start phone file upload: ${e.message}")
                    sendResponse(mapOf(
                        "type" to "phone_file_upload_status",
                        "uploadId" to uploadId,
                        "fileName" to safeFileName,
                        "success" to false,
                        "error" to (e.message ?: "Failed to open file for write")
                    ), session)
                }
            }

            "phone_file_upload_chunk" -> {
                val uploadId = json.get("uploadId")?.asString ?: return
                val active = activePhoneFileUploads[uploadId]
                if (active == null) {
                    Log.w(TAG, "Ignoring chunk for inactive uploadId=$uploadId")
                    return
                }
                if (active.failureReason != null) return

                fun failChunkAndCleanup(reason: String) {
                    active.failureReason = reason
                    activePhoneFileUploads.remove(uploadId)
                    try { active.outputStream.close() } catch (_: Exception) {}
                    try { if (active.tempFile.exists()) active.tempFile.delete() } catch (_: Exception) {}
                    Log.e(TAG, "Upload aborted at chunk ${active.nextChunkIndex} for ${active.targetFile.name}: $reason")
                    sendResponse(mapOf(
                        "type" to "phone_file_upload_status",
                        "uploadId" to uploadId,
                        "fileName" to active.targetFile.name,
                        "success" to false,
                        "error" to reason
                    ), session)
                }

                val chunkIdx = if (json.has("chunkIndex") && !json.get("chunkIndex").isJsonNull) {
                    json.get("chunkIndex").asInt
                } else null
                if (chunkIdx != null && chunkIdx != active.nextChunkIndex) {
                    failChunkAndCleanup("Chunk order mismatch (expected ${active.nextChunkIndex}, got $chunkIdx)")
                    return
                }

                val chunkOffset = if (json.has("offset") && !json.get("offset").isJsonNull) {
                    json.get("offset").asLong
                } else null
                if (chunkOffset != null && chunkOffset != active.writtenBytes) {
                    failChunkAndCleanup("Byte offset mismatch (expected ${active.writtenBytes}, got $chunkOffset)")
                    return
                }

                val chunkBase64 = json.get("chunk")?.asString
                if (chunkBase64 == null) {
                    failChunkAndCleanup("Missing base64 chunk payload at index ${active.nextChunkIndex}")
                    return
                }

                try {
                    val bytes = android.util.Base64.decode(chunkBase64, android.util.Base64.DEFAULT)
                    if (active.headerFilled < 4 && bytes.isNotEmpty()) {
                        val toCopy = minOf(4 - active.headerFilled, bytes.size)
                        System.arraycopy(bytes, 0, active.headerMagic, active.headerFilled, toCopy)
                        active.headerFilled += toCopy
                    }
                    active.outputStream.write(bytes)
                    active.digest.update(bytes)
                    active.writtenBytes += bytes.size
                    active.nextChunkIndex++
                    val shouldAck = active.nextChunkIndex == 1 ||
                        (active.nextChunkIndex % 8 == 0) ||
                        (active.totalSize > 0L && active.writtenBytes >= active.totalSize)
                    if (shouldAck) {
                        if (active.nextChunkIndex % 8 == 0) {
                            active.outputStream.flush()
                        }
                        sendResponse(mapOf(
                            "type" to "phone_file_upload_ack",
                            "uploadId" to uploadId,
                            "stage" to "chunk",
                            "writtenBytes" to active.writtenBytes,
                            "nextChunkIndex" to active.nextChunkIndex
                        ), session)
                    }
                } catch (e: Exception) {
                    failChunkAndCleanup("Failed to write upload chunk ${active.nextChunkIndex}: ${e.message}")
                }
            }

            "phone_file_upload_complete" -> {
                val uploadId = json.get("uploadId")?.asString ?: return
                val active = activePhoneFileUploads.remove(uploadId)
                if (active == null) {
                    sendResponse(mapOf(
                        "type" to "phone_file_upload_status",
                        "uploadId" to uploadId,
                        "fileName" to (json.get("fileName")?.asString ?: "file"),
                        "success" to false,
                        "error" to "Upload session missing or already closed"
                    ), session)
                    return
                }

                try {
                    active.outputStream.flush()
                    active.outputStream.close()
                } catch (e: Exception) {
                    if (active.failureReason == null) {
                        active.failureReason = "Failed to flush/close temp file: ${e.message}"
                    }
                }

                val expectedTotalSize = if (active.totalSize >= 0L) {
                    active.totalSize
                } else if (json.has("totalSize") && !json.get("totalSize").isJsonNull) {
                    json.get("totalSize").asLong
                } else {
                    -1L
                }
                val expectedSha = json.get("sha256")?.asString?.trim()?.lowercase()?.takeIf { it.isNotBlank() }
                    ?: active.expectedSha256
                val actualSha = active.digest.digest().joinToString("") { "%02x".format(it) }

                var validationError = active.failureReason
                if (validationError == null && expectedTotalSize >= 0L && active.writtenBytes != expectedTotalSize) {
                    validationError = "Incomplete transfer: received ${active.writtenBytes} of $expectedTotalSize bytes"
                }
                if (validationError == null && expectedSha != null && actualSha != expectedSha) {
                    validationError = "Checksum verification failed (SHA-256 mismatch)"
                }
                if (validationError == null && active.targetFile.name.endsWith(".apk", ignoreCase = true)) {
                    val isZip = active.writtenBytes >= 4L &&
                        active.headerFilled >= 4 &&
                        active.headerMagic[0] == 0x50.toByte() &&
                        active.headerMagic[1] == 0x4B.toByte() &&
                        active.headerMagic[2] == 0x03.toByte() &&
                        active.headerMagic[3] == 0x04.toByte()
                    if (!isZip) {
                        validationError = "Uploaded APK failed ZIP header check (invalid PK signature)"
                    }
                }

                if (validationError != null) {
                    try { if (active.tempFile.exists()) active.tempFile.delete() } catch (_: Exception) {}
                    Log.e(TAG, "Upload integrity check failed for ${active.targetFile.name}: $validationError")
                    sendResponse(mapOf(
                        "type" to "phone_file_upload_status",
                        "uploadId" to uploadId,
                        "fileName" to active.targetFile.name,
                        "success" to false,
                        "error" to validationError
                    ), session)
                    return
                }

                try {
                    if (active.targetFile.exists()) {
                        active.targetFile.delete()
                    }
                    val renamed = active.tempFile.renameTo(active.targetFile)
                    if (!renamed) {
                        active.tempFile.copyTo(active.targetFile, overwrite = true)
                        active.tempFile.delete()
                    }
                    if (!active.isInternalUpdate) {
                        try {
                            android.media.MediaScannerConnection.scanFile(
                                applicationContext,
                                arrayOf(active.targetFile.absolutePath),
                                null,
                                null
                            )
                        } catch (_: Exception) {}
                    }
                    Log.i(TAG, "Completed verified upload from PC: ${active.targetFile.absolutePath} (${active.writtenBytes} bytes, sha256=${actualSha.take(12)}..., internalUpdate=${active.isInternalUpdate})")
                    val statusPayload = mutableMapOf<String, Any>(
                        "type" to "phone_file_upload_status",
                        "uploadId" to uploadId,
                        "fileName" to active.targetFile.name,
                        "path" to active.targetFile.absolutePath,
                        "size" to active.writtenBytes,
                        "sha256" to actualSha,
                        "success" to true,
                        "isInternalUpdate" to active.isInternalUpdate
                    )
                    if (active.isInternalUpdate) {
                        statusPayload.putAll(getInstalledControllerMeta())
                        statusPayload.putAll(buildApkMetadataPayload(active.targetFile))
                    }
                    sendResponse(statusPayload, session)
                } catch (e: Exception) {
                    try { if (active.tempFile.exists()) active.tempFile.delete() } catch (_: Exception) {}
                    Log.e(TAG, "Failed to finalize upload ${active.targetFile.name}: ${e.message}")
                    sendResponse(mapOf(
                        "type" to "phone_file_upload_status",
                        "uploadId" to uploadId,
                        "fileName" to active.targetFile.name,
                        "success" to false,
                        "error" to (e.message ?: "Failed to finalize uploaded file")
                    ), session)
                }
            }

            "cancel_phone_file_upload" -> {
                val uploadId = json.get("uploadId")?.asString ?: return
                val active = activePhoneFileUploads.remove(uploadId)
                if (active != null) {
                    try { active.outputStream.close() } catch (_: Exception) {}
                    try { if (active.tempFile.exists()) active.tempFile.delete() } catch (_: Exception) {}
                    Log.i(TAG, "Cancelled upload from PC: ${active.targetFile.name}")
                }
            }
        }
    }
}
