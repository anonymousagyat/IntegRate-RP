package com.integrate.core

import android.content.Context
import android.os.Build
import android.util.Log
import com.google.gson.Gson
import com.google.gson.JsonObject
import kotlinx.coroutines.*

/**
 * Pure WebRTC Remote Client connecting Android to PC Controller
 * over direct peer-to-peer UDP via Google STUN (Zero WebSockets).
 */
object PcRemoteClient {

    private const val TAG = "PcRemoteClient"
    private const val PREFS_NAME = "testcnnct_prefs"
    private const val KEY_PAIRING_PIN = "pairing_pin"
    private const val KEY_DEVICE_TOKEN = "device_token"
    private const val KEY_PAIRED_PC_NAME = "paired_pc_name"
    private const val KEY_EXPLICITLY_FORGOTTEN = "explicitly_forgotten"
    private const val KEY_CONFIG_DEFAULT_PIN = "config_default_pin"
    private const val DEFAULT_PERSONAL_PIN = ""
    private const val DEFAULT_PERSONAL_TOKEN = ""
    private const val DEFAULT_PERSONAL_PC_NAME = "Workstation"

    @Volatile
    private var configuredPinDefault: String? = null

    private val gson = Gson()
    private val clientExceptionHandler = CoroutineExceptionHandler { _, throwable ->
        Log.e(TAG, "Client UI scope notice: ${throwable.message}", throwable)
    }
    private val clientScope = CoroutineScope(Dispatchers.Main + SupervisorJob() + clientExceptionHandler)

    private var activeListener: PcRemoteEventListener? = null
    private var connectionStateListener: ((Boolean, Long) -> Unit)? = null
    private var onPairingResultListener: ((Boolean, String) -> Unit)? = null
    private var onAuthResultListener: ((Boolean, String) -> Unit)? = null
    var onStatusListener: ((String) -> Unit)? = null
    var onPcNameListener: ((String) -> Unit)? = null
    var onBatteryListener: ((Int, Boolean, Boolean) -> Unit)? = null
    var onHardwareStatsListener: ((JsonObject) -> Unit)? = null

    private var appContext: Context? = null
    private var lastPingSent = 0L
    private var currentPingMs = -1L

    fun hasConfiguredPc(context: Context): Boolean {
        return getPin(context).isNotBlank() || AnoWebRtcManager.getDirectUrl(context).isNotBlank()
    }

    fun getPcHost(context: Context): String {
        val direct = AnoWebRtcManager.getDirectUrl(context)
        val pin = getPin(context)
        return when {
            direct.isNotBlank() -> direct
            pin.isNotBlank() -> "PIN: $pin"
            else -> "Not Configured"
        }
    }

    internal fun applyConfiguredPinDefault(context: Context, pin: String) {
        val clean = pin.trim()
        if (clean.isBlank()) return
        configuredPinDefault = clean
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (!prefs.getBoolean(KEY_EXPLICITLY_FORGOTTEN, false)) {
            val prevDefault = prefs.getString(KEY_CONFIG_DEFAULT_PIN, "") ?: ""
            val saved = prefs.getString(KEY_PAIRING_PIN, "") ?: ""
            if (saved.isBlank() || saved == prevDefault) {
                prefs.edit()
                    .putString(KEY_PAIRING_PIN, clean)
                    .putString(KEY_CONFIG_DEFAULT_PIN, clean)
                    .apply()
            } else {
                prefs.edit().putString(KEY_CONFIG_DEFAULT_PIN, clean).apply()
            }
        }
    }

    fun getPin(context: Context): String {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val saved = prefs.getString(KEY_PAIRING_PIN, "")?.trim() ?: ""
        if (saved.isNotBlank()) return saved
        val fallback = configuredPinDefault?.takeIf { it.isNotBlank() } ?: DEFAULT_PERSONAL_PIN
        return if (prefs.getBoolean(KEY_EXPLICITLY_FORGOTTEN, false)) "" else fallback
    }

    fun setPin(context: Context, pin: String) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putString(KEY_PAIRING_PIN, pin.trim())
            .putBoolean(KEY_EXPLICITLY_FORGOTTEN, false)
            .apply()
    }

    fun setPcHost(context: Context, host: String, port: Int = 2018) {
        val trimmed = host.trim()
        val digits = trimmed.replace(Regex("\\D"), "")
        if (!trimmed.contains(".") && !trimmed.contains(":") && digits.length == 6) {
            setPin(context, digits)
            connect(context)
        } else if (trimmed.isNotBlank()) {
            val withPort = if (trimmed.contains("://") || trimmed.contains(":")) trimmed else "$trimmed:$port"
            AnoWebRtcManager.setDirectUrl(context, withPort)
            AnoWebRtcManager.connect(context, withPort)
        }
    }

    fun getDeviceToken(context: Context): String {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val saved = prefs.getString(KEY_DEVICE_TOKEN, "")?.trim() ?: ""
        if (saved.isNotBlank()) return saved
        return if (prefs.getBoolean(KEY_EXPLICITLY_FORGOTTEN, false)) "" else DEFAULT_PERSONAL_TOKEN
    }

    fun setDeviceToken(context: Context, token: String, pcName: String = DEFAULT_PERSONAL_PC_NAME) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putString(KEY_DEVICE_TOKEN, token.trim())
            .putString(KEY_PAIRED_PC_NAME, pcName.trim())
            .putBoolean(KEY_EXPLICITLY_FORGOTTEN, false)
            .apply()
    }

    fun getPairedPcName(context: Context): String {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val saved = prefs.getString(KEY_PAIRED_PC_NAME, "")?.trim() ?: ""
        if (saved.isNotBlank() && !saved.contains("integ", ignoreCase = true)) return saved
        return if (prefs.getBoolean(KEY_EXPLICITLY_FORGOTTEN, false)) "Not Paired" else DEFAULT_PERSONAL_PC_NAME
    }

    fun getPcName(context: Context): String = getPairedPcName(context)

    fun isPaired(context: Context): Boolean = getPin(context).isNotBlank() || AnoWebRtcManager.getDirectUrl(context).isNotBlank()

    fun forgetDevice(context: Context) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .remove(KEY_PAIRING_PIN)
            .remove(KEY_DEVICE_TOKEN)
            .remove(KEY_PAIRED_PC_NAME)
            .putBoolean(KEY_EXPLICITLY_FORGOTTEN, true)
            .apply()
        AnoWebRtcManager.clearSavedNetworkEndpoints(context)
        disconnect()
    }

    fun setListener(listener: PcRemoteEventListener?) {
        activeListener = listener
    }

    private var pingJob: Job? = null
    @Volatile
    private var lastPongReceived = 0L

    fun setConnectionStateListener(listener: ((Boolean, Long) -> Unit)?) {
        connectionStateListener = listener
        listener?.invoke(isConnected(), currentPingMs)
        if (isConnected()) {
            sendPing()
        }
    }

    fun isConnected(): Boolean = AnoWebRtcManager.isConnected()
    fun isUsingTunnel(): Boolean = AnoWebRtcManager.isUsingTunnel()
    fun getTunnelUrl(): String = AnoWebRtcManager.getTunnelUrl()

    fun sendSinglePingOnOpen() {
        if (isConnected()) {
            lastPingSent = System.currentTimeMillis()
            send("ping")
        }
    }

    fun startPingLoop() {
        // Only ping once on open; do not repetitively loop in background
        sendSinglePingOnOpen()
    }

    fun stopPingLoop() {
        pingJob?.cancel()
        pingJob = null
    }

    fun setupManagerCallbacks(context: Context) {
        appContext = context.applicationContext
        AnoWebRtcManager.onConnected = {
            Log.i(TAG, "Connection link established! Listening for PC status...")
            TailConnectService.instance?.acquireActiveWakeLock()
            sendSinglePingOnOpen()
            clientScope.launch {
                connectionStateListener?.invoke(true, if (currentPingMs > 0) currentPingMs else 15L)
                // AnoWebRtcManager already dispatched the authoritative pair_request handshake on onOpen.
                send("pc_get_taskbar")
            }
            TailConnectService.instance?.updateForegroundNotification()
        }

        AnoWebRtcManager.onDisconnected = {
            Log.i(TAG, "Cloudflare Quick Tunnel Disconnected.")
            TailConnectService.instance?.releaseActiveWakeLock()
            stopPingLoop()
            currentPingMs = -1L
            clientScope.launch {
                connectionStateListener?.invoke(false, -1L)
            }
            TailConnectService.instance?.updateForegroundNotification()
        }

        AnoWebRtcManager.onControlMessage = { text ->
            handleTextMessage(text)
        }

        AnoWebRtcManager.onVideoFrame = { bytes ->
            activeListener?.onPcScreenBinaryFrame(bytes)
        }

        AnoWebRtcManager.onError = { error ->
            Log.w(TAG, "WebRTC error: $error")
            stopPingLoop()
            clientScope.launch {
                onPairingResultListener?.invoke(false, error)
                connectionStateListener?.invoke(false, -1L)
            }
        }

        AnoWebRtcManager.onStatusUpdate = { status ->
            clientScope.launch {
                onStatusListener?.invoke(status)
            }
        }
    }

    fun startBackgroundSentinel(context: Context) {
        val pin = getPin(context)
        val directUrl = AnoWebRtcManager.getDirectUrl(context)
        if (pin.length == 6) {
            Log.i(TAG, "Starting passive background sentinel for paired PIN: $pin")
            setupManagerCallbacks(context)
            AnoWebRtcManager.startPassiveSentinel(context, pin)
        } else if (directUrl.isNotBlank()) {
            Log.i(TAG, "Connecting background link to direct URL: $directUrl")
            setupManagerCallbacks(context)
            AnoWebRtcManager.connect(context, directUrl)
        }
    }

    fun connect(context: Context) {
        appContext = context.applicationContext
        val pin = getPin(context)
        val directUrl = AnoWebRtcManager.getDirectUrl(context)
        if (pin.isBlank() && directUrl.isBlank()) return
        setupManagerCallbacks(context)
        if (isConnected()) {
            sendSinglePingOnOpen()
            return
        }
        if (pin.length == 6) {
            AnoWebRtcManager.connect(context, pin)
        } else if (directUrl.isNotBlank()) {
            AnoWebRtcManager.connect(context, directUrl)
        }
    }

    fun pairWithPin(pin: String, onResult: (Boolean, String) -> Unit) {
        val ctx = appContext ?: return
        pairWithPin(ctx, pin, onResult)
    }

    fun pairWithPin(context: Context, pin: String, onResult: (Boolean, String) -> Unit) {
        appContext = context.applicationContext
        onPairingResultListener = onResult
        val cleanPin = pin.trim()
        setPin(context, cleanPin)
        setupManagerCallbacks(context)
        AnoWebRtcManager.connect(context, cleanPin)
    }

    fun pairWithDirectConfig(
        context: Context,
        rawUrlOrConfig: String,
        pinInput: String,
        signalHostInput: String,
        firebaseHostInput: String,
        onResult: (Boolean, String) -> Unit
    ) {
        appContext = context.applicationContext
        onPairingResultListener = onResult

        var parsedUrl = rawUrlOrConfig.trim()
        var parsedPin = pinInput.trim().replace(Regex("[^0-9]"), "")
        var parsedSignal = signalHostInput.trim()
        var parsedFirebase = firebaseHostInput.trim()

        // Support Setup JSON from browser wizard OR integrate://pair / ano://connect URI
        if (parsedUrl.startsWith("{")) {
            try {
                val obj = gson.fromJson(parsedUrl, JsonObject::class.java)
                if (obj != null) {
                    val u = obj.get("url")?.asString
                    if (!u.isNullOrBlank()) parsedUrl = u.trim()
                    val p = obj.get("pin")?.asString?.replace(Regex("[^0-9]"), "")
                    if (!p.isNullOrBlank() && parsedPin.length != 6) parsedPin = p
                    val sig = obj.get("signalHost")?.asString ?: obj.get("signal")?.asString
                    if (!sig.isNullOrBlank() && parsedSignal.isBlank()) parsedSignal = sig.trim()
                    val fb = obj.get("firebaseDbHost")?.asString ?: obj.get("fb")?.asString
                    if (!fb.isNullOrBlank() && parsedFirebase.isBlank()) parsedFirebase = fb.trim()
                }
            } catch (_: Exception) {}
        } else if (parsedUrl.startsWith("integrate://", ignoreCase = true) || parsedUrl.startsWith("ano://", ignoreCase = true)) {
            try {
                val uri = android.net.Uri.parse(parsedUrl)
                val u = uri.getQueryParameter("url")
                if (!u.isNullOrBlank()) parsedUrl = u.trim()
                val p = uri.getQueryParameter("pin")?.replace(Regex("[^0-9]"), "")
                if (!p.isNullOrBlank() && parsedPin.length != 6) parsedPin = p
                val sig = uri.getQueryParameter("signal")
                if (!sig.isNullOrBlank() && parsedSignal.isBlank()) parsedSignal = sig.trim()
                val fb = uri.getQueryParameter("fb")
                if (!fb.isNullOrBlank() && parsedFirebase.isBlank()) parsedFirebase = fb.trim()
            } catch (_: Exception) {}
        }

        if (parsedSignal.isNotBlank() || parsedFirebase.isNotBlank()) {
            AnoWebRtcManager.setRelayHosts(context, parsedSignal, parsedFirebase)
        }
        if (parsedPin.length == 6) {
            setPin(context, parsedPin)
        }
        setupManagerCallbacks(context)

        if (parsedUrl.isNotBlank() && !parsedUrl.startsWith("{")) {
            val cleanUrl = AnoWebRtcManager.normalizeHttpUrl(parsedUrl)
            AnoWebRtcManager.setDirectUrl(context, cleanUrl)
            AnoWebRtcManager.connect(context, cleanUrl)
        } else if (parsedPin.length == 6) {
            AnoWebRtcManager.connect(context, parsedPin)
        } else {
            onResult(false, "Enter a valid Server URL, Setup JSON, or 6-digit PIN")
        }
    }

    fun disconnect() {
        stopPingLoop()
        AnoWebRtcManager.disconnect()
    }

    fun notifyAppClosing() {
        stopPingLoop()
        try {
            sendRaw(gson.toJson(mapOf("type" to "app_closing")))
        } catch (_: Exception) {}
        disconnect()
    }

    private fun handleTextMessage(text: String) {
        try {
            val json = gson.fromJson(text, JsonObject::class.java)
            val type = json.get("type")?.asString ?: json.get("action")?.asString ?: ""

            when (type) {
                "pair_response" -> {
                    val success = json.get("success")?.asBoolean ?: false
                    if (success) {
                        val deviceToken = json.get("deviceToken")?.asString ?: ""
                        val rawPcName = json.get("pcName")?.asString?.trim() ?: ""
                        val pcName = if (rawPcName.isBlank() || rawPcName.contains("integ", ignoreCase = true)) {
                            "Workstation"
                        } else {
                            rawPcName
                        }
                        if (deviceToken.isNotBlank()) {
                            appContext?.let { setDeviceToken(it, deviceToken, pcName) }
                            Log.i(TAG, "WebRTC Pairing successful with $pcName!")
                            clientScope.launch {
                                onPcNameListener?.invoke(pcName)
                                onPairingResultListener?.invoke(true, "Connected")
                            }
                        }
                    } else {
                        val msg = json.get("message")?.asString ?: "Pairing failed"
                        clientScope.launch {
                            onPairingResultListener?.invoke(false, msg)
                        }
                    }
                }
                "pong" -> {
                    lastPongReceived = System.currentTimeMillis()
                    if (lastPingSent > 0) {
                        currentPingMs = (System.currentTimeMillis() - lastPingSent).coerceAtLeast(1L)
                        clientScope.launch {
                            connectionStateListener?.invoke(true, currentPingMs)
                        }
                    }
                    activeListener?.onPcMessage("pong", json)
                }
                "session_close", "app_closing" -> {
                    Log.i(TAG, "PC Server notified session close / app closing.")
                    stopPingLoop()
                    currentPingMs = -1L
                    disconnect()
                    clientScope.launch {
                        connectionStateListener?.invoke(false, -1L)
                    }
                }
                "taskbar_apps" -> {
                    activeListener?.onTaskbarApps(text)
                }
                "pc_screen_frame" -> {
                    val data = json.get("data")?.asString
                    if (data != null) {
                        activeListener?.onPcScreenFrame(data)
                    }
                }
                "window_focused", "power_status", "pc_hardware_stats", "pc_battery_status", "pc_processes_list", "start_apps", "launch_status", "pc_kill_result", "pc_files_response", "pc_file_action_result", "file_download_start", "file_download_chunk", "file_download_complete", "file_download_error", "upload_phone_to_pc_status" -> {
                    if (type == "pc_battery_status") {
                        val percent = json.get("percent")?.asInt ?: 100
                        val isCharging = json.get("isCharging")?.asBoolean ?: false
                        val hasBattery = json.get("hasBattery")?.asBoolean ?: true
                        clientScope.launch {
                            onBatteryListener?.invoke(percent, isCharging, hasBattery)
                        }
                    } else if (type == "pc_hardware_stats") {
                        val data = json.getAsJsonObject("data") ?: json
                        clientScope.launch {
                            onHardwareStatsListener?.invoke(data)
                        }
                    }
                    activeListener?.onPcMessage(type, json)
                }
                else -> {
                    activeListener?.onPcMessage(type, json)
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Error handling PC WebRTC message: ${e.message}")
        }
    }

    fun sendRaw(text: String) {
        AnoWebRtcManager.sendControl(text)
    }

    fun send(action: String, extra: Map<String, Any> = emptyMap()) {
        if (action.startsWith("{") && action.endsWith("}")) {
            sendRaw(action)
            return
        }
        val payload = mutableMapOf<String, Any>("action" to action)
        payload.putAll(extra)
        sendRaw(gson.toJson(payload))
    }

    fun sendPing() {
        lastPingSent = System.currentTimeMillis()
        send("ping")
    }

    fun sendTap(nx: Float, ny: Float, button: String = "left", clickType: String = "click") {
        send("pc_mouse_tap", mapOf(
            "nx" to nx,
            "ny" to ny,
            "button" to button,
            "clickType" to clickType
        ))
    }

    fun sendMouseMoveNorm(nx: Float, ny: Float) {
        send("pc_mouse_move_norm", mapOf("nx" to nx, "ny" to ny))
    }

    fun sendMove(dx: Int, dy: Int) {
        send("pc_mouse_move", mapOf("dx" to dx, "dy" to dy))
    }

    fun sendClick(button: String = "left", clickType: String = "click") {
        send("pc_mouse_click", mapOf("button" to button, "clickType" to clickType))
    }

    fun sendScroll(dy: Int) {
        send("pc_mouse_scroll", mapOf("dy" to dy))
    }

    fun sendKey(key: String) {
        send("pc_key", mapOf("key" to key))
    }

    fun sendType(text: String) {
        send("pc_type", mapOf("text" to text))
    }

    fun sendHotkey(keys: List<String>) {
        send("pc_hotkey", mapOf("keys" to keys))
    }

    fun sendPower(option: String) {
        send("pc_power", mapOf("powerOption" to option))
    }

    fun focusWindow(hwnd: Long) {
        send("pc_focus_window", mapOf("hwnd" to hwnd))
    }

    fun launchApp(path: String) {
        send("pc_launch_app", mapOf("path" to path))
    }

    fun getStartApps() {
        send("pc_get_start_apps")
    }

    fun startStream() {
        send("start_pc_screen_stream")
    }

    fun stopStream() {
        send("stop_pc_screen_stream")
    }
}
