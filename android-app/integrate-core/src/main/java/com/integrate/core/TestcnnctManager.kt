package com.integrate.core

import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import com.google.gson.Gson
import com.google.gson.JsonObject
import kotlinx.coroutines.*
import okhttp3.*
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import javax.net.ssl.HttpsURLConnection
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

typealias AnoCloudflareManager = TestcnnctManager
typealias AnoTunnelManager = TestcnnctManager
typealias AnoWebRtcManager = TestcnnctManager

/**
 * Resilient Dual-Tier Auto-Connect & Cloudflare Tunnel Manager for Testcnnct.
 * Tier 1: Local Wi-Fi LAN UDP sniffer (Port 2020) for <15ms instant connection when on same network.
 * Tier 2: Self-healing Cloudflare WAN Quick Tunnel + Broker with live fallback.
 */
object TestcnnctManager {

    private const val TAG = "TestcnnctManager"
    private const val UDP_PORT = 2020
    private const val PREFS_NAME = "testcnnct_sentinel_prefs"
    private const val KEY_LAST_KNOWN_PC_IP = "last_known_pc_ip"
    private const val KEY_DIRECT_URL = "custom_direct_url"
    private const val KEY_SIGNAL_HOST = "custom_signal_host"
    private const val KEY_FIREBASE_DB_HOST = "custom_firebase_db_host"
    private const val KEY_CONFIG_DIRECT_URL = "config_default_direct_url"
    private const val KEY_CONFIG_SIGNAL_HOST = "config_default_signal_host"
    private const val KEY_CONFIG_FIREBASE_DB_HOST = "config_default_firebase_db_host"
    private const val KEY_INSTALL_UUID = "install_uuid"
    private const val DEFAULT_SIGNAL_HOST = ""
    private const val DEFAULT_FIREBASE_DB_HOST = ""
    @Volatile private var configuredSignalHost: String? = null
    @Volatile private var configuredFirebaseDbHost: String? = null
    @Volatile private var configuredDirectUrl: String? = null
    private val gson = Gson()
    private val scopeExceptionHandler = CoroutineExceptionHandler { _, throwable ->
        Log.e(TAG, "Transport scope notice: ${throwable.message}", throwable)
    }
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob() + scopeExceptionHandler)

    // WebSocket Client
    private var tunnelWebSocket: WebSocket? = null
    private val isTunnelConnected = AtomicBoolean(false)
    private val isConnecting = AtomicBoolean(false)
    private var currentPin: String = ""
    private var activeTunnelUrl: String = ""
    private var appContext: Context? = null
    private var isExplicitlyDisconnected = false
    private var reconnectJob: Job? = null
    private var reconnectAttempts = 0
    private val connectionLock = Any()

    // Passive Listeners
    private var udpJob: Job? = null
    private var udpSocket: DatagramSocket? = null
    private var wanStreamJob: Job? = null
    private var wanStreamCall: Call? = null
    private var wanStreamWebSocket: WebSocket? = null
    private var signalingJob: Job? = null
    private var initRetryJob: Job? = null
    private var connectionTimeoutJob: Job? = null

    // Transient WakeLock for Handshake Completion (Auto-released in <=10s)
    private var transientWakeLock: PowerManager.WakeLock? = null

    // OkHttp Clients (Zero background transport pings to prevent battery drain)
    // Tunnel Signal Metadata
    data class TunnelSignal(
        val url: String,
        val probeNonce: Long = 0L,
        val updatedAt: Long = 0L
    )

    @Volatile private var lastHandledProbeNonce: Long = 0L
    @Volatile private var lastConnectedUrl: String = ""
    @Volatile private var blockedUntilMs: Long = 0L
    @Volatile private var blockedAtNonce: Long = 0L
    @Volatile private var blockedConsecutiveHits: Int = 0
    @Volatile private var cachedIdentityPayload: Map<String, Any>? = null
    private var firebaseSseJob: Job? = null

    // OkHttp Clients (15s transport keepalive ping prevents 5G carrier NAT drop while conserving battery)
    private val okHttpClient = OkHttpClient.Builder()
        .pingInterval(15, TimeUnit.SECONDS)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private val sseClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    // Callbacks
    var onConnected: (() -> Unit)? = null
    var onDisconnected: (() -> Unit)? = null
    var onControlMessage: ((String) -> Unit)? = null
    var onVideoFrame: ((ByteArray) -> Unit)? = null
    var onError: ((String) -> Unit)? = null
    var onStatusUpdate: ((String) -> Unit)? = null
    @Volatile var isAppInForeground: Boolean = true

    fun initFactory(context: Context) {
        // No-op for WebSocket architecture (preserves backward compatibility)
    }

    fun getTunnelUrl(): String = activeTunnelUrl

    fun isConnected(): Boolean {
        return isTunnelConnected.get() && tunnelWebSocket != null
    }

    fun isUsingTunnel(): Boolean = true

    private fun isBlockedCooldownActive(incomingNonce: Long = 0L): Boolean {
        if (incomingNonce > 0L && incomingNonce > blockedAtNonce && blockedUntilMs > 0L) {
            Log.i(TAG, "Fresh PC wake nonce ($incomingNonce > $blockedAtNonce) cleared blocked cooldown.")
            blockedUntilMs = 0L
            blockedConsecutiveHits = 0
            return false
        }
        return System.currentTimeMillis() < blockedUntilMs
    }

    private fun applyBlockedCooldown(pcNonce: Long = 0L) {
        blockedConsecutiveHits = (blockedConsecutiveHits + 1).coerceAtMost(5)
        val cooldownMs = when (blockedConsecutiveHits) {
            1 -> 60_000L
            2 -> 180_000L
            else -> 300_000L
        }
        blockedUntilMs = System.currentTimeMillis() + cooldownMs
        if (pcNonce > 0L) {
            blockedAtNonce = pcNonce
        } else if (lastHandledProbeNonce > 0L) {
            blockedAtNonce = lastHandledProbeNonce
        }
        Log.w(TAG, "Device blocked by PC controller. Entering ${cooldownMs / 1000}s reconnect cooldown (nonce=$blockedAtNonce).")
    }

    private fun sha256Hex(raw: String): String {
        return try {
            val digest = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
            digest.joinToString("") { "%02x".format(it) }
        } catch (_: Exception) {
            raw.hashCode().toUInt().toString(16)
        }
    }

    private fun getOrCreateInstallUuid(context: Context): String {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val existing = prefs.getString(KEY_INSTALL_UUID, null)
        if (!existing.isNullOrBlank()) return existing
        val created = UUID.randomUUID().toString()
        prefs.edit().putString(KEY_INSTALL_UUID, created).apply()
        return created
    }

    private fun getDeviceIdentityPayload(context: Context?): Map<String, Any> {
        cachedIdentityPayload?.let { return it }
        val androidId = try {
            if (context != null) {
                Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID) ?: ""
            } else ""
        } catch (_: Exception) { "" }
        val installUuid = context?.let { getOrCreateInstallUuid(it) } ?: ""
        val manufacturer = Build.MANUFACTURER ?: ""
        val brand = Build.BRAND ?: ""
        val model = Build.MODEL ?: ""
        val device = Build.DEVICE ?: ""
        val hardware = Build.HARDWARE ?: ""
        val product = Build.PRODUCT ?: ""
        val board = Build.BOARD ?: ""
        val fingerprint = Build.FINGERPRINT ?: ""
        val rawComposite = "$androidId|$manufacturer|$brand|$model|$device|$hardware|$fingerprint"
        val identitySignature = sha256Hex(rawComposite)
        val hardwareId = if (androidId.isNotBlank()) "hw_${androidId}_${identitySignature.take(8)}" else "hw_${identitySignature.take(16)}"

        val pkgName = context?.packageName ?: ""
        val identity = mapOf<String, Any>(
            "hardwareId" to hardwareId,
            "androidId" to androidId,
            "installUuid" to installUuid,
            "packageName" to pkgName,
            "manufacturer" to manufacturer,
            "brand" to brand,
            "model" to model,
            "device" to device,
            "hardware" to hardware,
            "product" to product,
            "board" to board,
            "fingerprint" to fingerprint,
            "androidRelease" to (Build.VERSION.RELEASE ?: ""),
            "sdkInt" to Build.VERSION.SDK_INT,
            "identitySignature" to identitySignature
        )
        if (context != null) {
            cachedIdentityPayload = identity
        }
        return identity
    }

    private fun acquireTransientWakeLock(timeoutMs: Long = 10000L) {
        try {
            val ctx = appContext ?: return
            val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            if (transientWakeLock == null) {
                transientWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Testcnnct::TransientHandshakeLock").apply {
                    setReferenceCounted(false)
                }
            }
            transientWakeLock?.acquire(timeoutMs)
            Log.d(TAG, "⚡ Acquired transient WakeLock for ${timeoutMs}ms to finish connection handshake")
        } catch (e: Exception) {
            Log.w(TAG, "Transient wake lock notice: ${e.message}")
        }
    }

    private fun releaseTransientWakeLock() {
        try {
            if (transientWakeLock?.isHeld == true) {
                transientWakeLock?.release()
                Log.d(TAG, "Released transient WakeLock")
            }
        } catch (_: Exception) {}
    }

    fun cacheLastKnownPcIp(ip: String) {
        val ctx = appContext ?: return
        try {
            ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_LAST_KNOWN_PC_IP, ip)
                .apply()
        } catch (_: Exception) {}
    }

    fun getLastKnownPcIp(): String? {
        val ctx = appContext ?: return null
        return try {
            ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getString(KEY_LAST_KNOWN_PC_IP, null)
        } catch (_: Exception) {
            null
        }
    }

    fun sanitizeHost(raw: String?): String {
        return (raw ?: "").trim()
            .replace(Regex("^https?://", RegexOption.IGNORE_CASE), "")
            .replace(Regex("^wss?://", RegexOption.IGNORE_CASE), "")
            .trimEnd('/')
    }

    fun normalizeHttpUrl(raw: String): String {
        val s = raw.trim().trimEnd('/')
        if (s.isBlank()) return ""
        val withScheme = when {
            s.startsWith("http://", ignoreCase = true) || s.startsWith("https://", ignoreCase = true) -> s
            s.startsWith("ws://", ignoreCase = true) -> "http://" + s.substring(5)
            s.startsWith("wss://", ignoreCase = true) -> "https://" + s.substring(6)
            Regex("^(\\d{1,3}\\.){3}\\d{1,3}(:\\d+)?$").matches(s) || s.startsWith("localhost", ignoreCase = true) -> "http://$s"
            else -> "https://$s"
        }
        // Add default controller port 2018 for bare IPv4 / Tailscale 100.x without explicit port
        return if (Regex("^http://(?:(\\d{1,3}\\.){3}\\d{1,3}|localhost)$", RegexOption.IGNORE_CASE).matches(withScheme)) {
            "$withScheme:2018"
        } else {
            withScheme
        }
    }

    internal fun applyConfiguredDirectUrl(context: Context, url: String) {
        val clean = if (url.isBlank()) "" else normalizeHttpUrl(url)
        if (clean.isBlank()) return
        configuredDirectUrl = clean
        appContext = context.applicationContext
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val prev = prefs.getString(KEY_CONFIG_DIRECT_URL, "") ?: ""
        val saved = prefs.getString(KEY_DIRECT_URL, "") ?: ""
        if (saved.isBlank() || saved == prev) {
            prefs.edit()
                .putString(KEY_DIRECT_URL, clean)
                .putString(KEY_CONFIG_DIRECT_URL, clean)
                .apply()
        } else {
            prefs.edit().putString(KEY_CONFIG_DIRECT_URL, clean).apply()
        }
    }

    internal fun applyConfiguredRelayHosts(context: Context, signalHost: String?, firebaseDbHost: String?) {
        appContext = context.applicationContext
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val cleanSig = sanitizeHost(signalHost)
        val cleanFb = sanitizeHost(firebaseDbHost)
        val edit = prefs.edit()
        if (cleanSig.isNotBlank()) {
            configuredSignalHost = cleanSig
            val prevSig = prefs.getString(KEY_CONFIG_SIGNAL_HOST, "") ?: ""
            val savedSig = prefs.getString(KEY_SIGNAL_HOST, "") ?: ""
            if (savedSig.isBlank() || savedSig == prevSig) {
                edit.putString(KEY_SIGNAL_HOST, cleanSig)
            }
            edit.putString(KEY_CONFIG_SIGNAL_HOST, cleanSig)
        }
        if (cleanFb.isNotBlank()) {
            configuredFirebaseDbHost = cleanFb
            val prevFb = prefs.getString(KEY_CONFIG_FIREBASE_DB_HOST, "") ?: ""
            val savedFb = prefs.getString(KEY_FIREBASE_DB_HOST, "") ?: ""
            if (savedFb.isBlank() || savedFb == prevFb) {
                edit.putString(KEY_FIREBASE_DB_HOST, cleanFb)
            }
            edit.putString(KEY_CONFIG_FIREBASE_DB_HOST, cleanFb)
        }
        edit.apply()
    }

    fun setDirectUrl(context: Context, url: String?) {
        appContext = context.applicationContext
        val clean = if (url.isNullOrBlank()) "" else normalizeHttpUrl(url)
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_DIRECT_URL, clean)
            .apply()
    }

    fun getDirectUrl(context: Context? = appContext): String {
        val ctx = context ?: return configuredDirectUrl ?: ""
        val saved = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_DIRECT_URL, "") ?: ""
        return saved.ifBlank { configuredDirectUrl ?: "" }
    }

    fun setRelayHosts(context: Context, signalHost: String?, firebaseDbHost: String?) {
        appContext = context.applicationContext
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_SIGNAL_HOST, sanitizeHost(signalHost))
            .putString(KEY_FIREBASE_DB_HOST, sanitizeHost(firebaseDbHost))
            .apply()
    }

    fun getSignalHost(context: Context? = appContext): String {
        val ctx = context ?: return configuredSignalHost ?: DEFAULT_SIGNAL_HOST
        val saved = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_SIGNAL_HOST, "")?.trim() ?: ""
        return saved.ifBlank { configuredSignalHost ?: DEFAULT_SIGNAL_HOST }
    }

    fun getFirebaseDbHost(context: Context? = appContext): String {
        val ctx = context ?: return configuredFirebaseDbHost ?: DEFAULT_FIREBASE_DB_HOST
        val saved = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_FIREBASE_DB_HOST, "")?.trim() ?: ""
        return saved.ifBlank { configuredFirebaseDbHost ?: DEFAULT_FIREBASE_DB_HOST }
    }

    fun clearSavedNetworkEndpoints(context: Context) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .remove(KEY_LAST_KNOWN_PC_IP)
            .remove(KEY_DIRECT_URL)
            .remove(KEY_SIGNAL_HOST)
            .remove(KEY_FIREBASE_DB_HOST)
            .apply()
    }

    private fun probeDirectUrl(pin: String) {
        val savedDirectUrl = getDirectUrl(appContext)
        if (savedDirectUrl.isBlank()) return
        scope.launch(Dispatchers.IO) {
            try {
                if (isConnected()) return@launch
                val base = normalizeHttpUrl(savedDirectUrl)
                val pingUrl = URL("$base/api/phone/ping")
                val conn = (pingUrl.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 2500
                    readTimeout = 2500
                }
                if (conn.responseCode in 200..299) {
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    conn.disconnect()
                    if (body.contains("\"success\":true") && (pin.isBlank() || body.contains("\"pin\":\"$pin\"") || body.contains(pin))) {
                        Log.i(TAG, "⚡ Direct/Tailscale/Tunnel endpoint reachable ($base)! Connecting...")
                        acquireTransientWakeLock(10000L)
                        onStatusUpdate?.invoke("Connecting Direct Link...")
                        activeTunnelUrl = base
                        connectTunnelWebSocket(base)
                    }
                } else {
                    conn.disconnect()
                }
            } catch (_: Exception) {}
        }
    }

    private fun probeUsbCableLoopback(pin: String) {
        scope.launch(Dispatchers.IO) {
            try {
                if (isConnected()) return@launch
                val url = URL("http://127.0.0.1:2018/api/phone/ping")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 600
                    readTimeout = 600
                }
                if (conn.responseCode in 200..299) {
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    conn.disconnect()
                    if (body.contains("\"success\":true") && (body.contains("\"pin\":\"$pin\"") || body.contains(pin))) {
                        Log.i(TAG, "⚡ Super-fast direct USB Loopback Link (127.0.0.1:2018) detected via ADB Reverse! Connecting...")
                        acquireTransientWakeLock(10000L)
                        onStatusUpdate?.invoke("USB Cable Link (<0.5ms)")
                        stopPassiveListening()
                        connectTunnelWebSocket("ws://127.0.0.1:2018/ws-phone")
                    }
                } else {
                    conn.disconnect()
                }
            } catch (_: Exception) {}
        }
    }

    private fun probeLastKnownPcIp(pin: String) {
        val lastIp = getLastKnownPcIp() ?: return
        scope.launch(Dispatchers.IO) {
            try {
                if (isConnected()) return@launch
                val url = URL("http://$lastIp:2018/api/phone/ping")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 1200
                    readTimeout = 1200
                }
                if (conn.responseCode in 200..299) {
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    conn.disconnect()
                    if (body.contains("\"success\":true") && (body.contains("\"pin\":\"$pin\"") || body.contains(pin))) {
                        Log.i(TAG, "⚡ Fast direct LAN probe succeeded to $lastIp:2018! Connecting...")
                        acquireTransientWakeLock(10000L)
                        onStatusUpdate?.invoke("Fast LAN Link ($lastIp)")
                        stopPassiveListening()
                        connectTunnelWebSocket("ws://$lastIp:2018/ws-phone")
                    }
                } else {
                    conn.disconnect()
                }
            } catch (_: Exception) {}
        }
    }

    private fun notifyPhoneOpened(pin: String) {
        scope.launch(Dispatchers.IO) {
            try {
                postSignalMessage("$pin/pc", mapOf(
                    "type" to "phone_opened",
                    "pin" to pin,
                    "device" to "${Build.MANUFACTURER} ${Build.MODEL}",
                    "timestamp" to System.currentTimeMillis()
                ))
            } catch (e: Exception) {
                Log.d(TAG, "Notice posting phone opened: ${e.message}")
            }
        }
    }

    /**
     * Ultra-Low-Power Passive Sentinel Mode for Background Standby.
     * Keeps no continuous WakeLock (<0.3% battery/hr).
     * Wakes CPU only on incoming LAN UDP beacon or WAN push event from PC.
     */
    fun startZeroDrainListening(context: Context, pin: String) = startPassiveSentinel(context, pin)

    fun startPassiveSentinel(context: Context, pin: String) {
        val cleanPin = pin.trim().replace(Regex("[^0-9]"), "")
        if (cleanPin.length != 6) return
        appContext = context.applicationContext
        currentPin = cleanPin
        isExplicitlyDisconnected = false
        reconnectJob?.cancel()
        connectionTimeoutJob?.cancel()
        connectionTimeoutJob = null

        if (isConnected()) {
            Log.d(TAG, "Sentinel check: Already connected to PC, maintaining active session.")
            return
        }

        Log.i(TAG, "🛡️ Passive Background Sentinel active for PIN $cleanPin (Low-Power Standby)")
        onStatusUpdate?.invoke("Standby (Waiting for PC)")

        // Probe USB loopback (<0.5ms), Direct URL / Tailscale, and last known PC IP on LAN (<15ms)
        probeUsbCableLoopback(cleanPin)
        probeDirectUrl(cleanPin)
        probeLastKnownPcIp(cleanPin)

        // Tier 1: Local Wi-Fi UDP Sniffer (Zero CPU, kernel socket wake)
        startLanUdpSniffer(cleanPin)

        // Tier 2: Resilient Sentinel Loop + Optional Custom Broker
        startWanBrokerSentinelLoop(cleanPin)
    }

    /**
     * Start dual-tier connection discovery:
     * 1. Local LAN UDP Sniffer on Port 9092 (<15ms).
     * 2. Passive WAN SSE stream + Broker probe as fallback.
     */
    fun connect(context: Context, pinOrUrl: String) {
        appContext = context.applicationContext
        isExplicitlyDisconnected = false
        blockedUntilMs = 0L
        blockedConsecutiveHits = 0
        reconnectJob?.cancel()
        reconnectAttempts = 0

        val input = pinOrUrl.trim()
        if (input.isBlank()) {
            onError?.invoke("PIN or Tunnel URL cannot be blank")
            return
        }

        val savedPin = PcRemoteClient.getPin(context).replace(Regex("[^0-9]"), "")
        if (savedPin.length == 6) {
            currentPin = savedPin
        }

        // Direct URL / Tailscale / IP Connect Mode
        if (input.startsWith("http://", ignoreCase = true) ||
            input.startsWith("https://", ignoreCase = true) ||
            input.startsWith("ws://", ignoreCase = true) ||
            input.startsWith("wss://", ignoreCase = true) ||
            Regex("^(\\d{1,3}\\.){3}\\d{1,3}(:\\d+)?$").matches(input)) {
            val normalized = normalizeHttpUrl(input)
            setDirectUrl(context, normalized)
            Log.i(TAG, "Direct URL provided: $normalized. Connecting directly...")
            cleanupSession()
            isConnecting.set(true)
            activeTunnelUrl = normalized
            connectTunnelWebSocket(normalized)
            return
        }

        if (isConnected()) {
            Log.i(TAG, "Already connected to PC, skipping connect.")
            return
        }

        val cleanPin = input.replace(Regex("[^0-9]"), "")
        if (cleanPin.length != 6) {
            onError?.invoke("Please enter a valid 6-digit PIN or URL")
            return
        }

        currentPin = cleanPin
        cleanupSession()
        isConnecting.set(true)

        Log.i(TAG, "⚡ Initiating Dual-Tier Connection for PIN $cleanPin...")
        onStatusUpdate?.invoke("Searching for PC...")

        // 25-second connection watchdog for UI feedback (does NOT kill background sentinel)
        connectionTimeoutJob = scope.launch {
            delay(25000)
            if (isConnecting.get() && !isConnected()) {
                Log.i(TAG, "Initial UI connect window elapsed. Continuing in low-power Sentinel Standby...")
                isConnecting.set(false)
                onStatusUpdate?.invoke("PC offline. Waiting for server...")
            }
        }

        // Fast Direct USB (<0.5ms), Direct/Tailscale URL, and LAN Probe (<15ms)
        probeUsbCableLoopback(cleanPin)
        probeDirectUrl(cleanPin)
        probeLastKnownPcIp(cleanPin)

        // Tier 1: Local Wi-Fi UDP Sniffer
        startLanUdpSniffer(cleanPin)

        // Tier 2: Sentinel Loop + Optional Custom Broker
        startWanBrokerSentinelLoop(cleanPin)
        checkExistingBrokerSignal(cleanPin)
    }

    /**
     * Tier 1: Passive Local Wi-Fi UDP Sniffer on Port 9092.
     * Instant <15ms direct connection when on same Wi-Fi router.
     */
    private fun startLanUdpSniffer(pin: String) {
        if (udpJob?.isActive == true) return
        udpJob?.cancel()
        udpJob = scope.launch(Dispatchers.IO) {
            while (isActive && !isConnected()) {
                try {
                    udpSocket?.close()
                    val socket = DatagramSocket(null).apply {
                        reuseAddress = true
                        broadcast = true
                        bind(InetSocketAddress(UDP_PORT))
                    }
                    udpSocket = socket
                    val buffer = ByteArray(1024)
                    Log.i(TAG, "📡 LAN UDP Sniffer listening on port $UDP_PORT (PIN: $pin)")
                    while (isActive && !isConnected()) {
                        val packet = DatagramPacket(buffer, buffer.size)
                        socket.receive(packet)
                        val text = String(packet.data, 0, packet.length).trim()
                        if (text.startsWith("TESTCNNCT_HELLO:$pin") || text == "TESTCNNCT_HELLO") {
                            val parts = text.split(":")
                            val udpNonce = if (parts.size >= 3) parts[2].toLongOrNull() ?: 0L else 0L
                            if (isBlockedCooldownActive(udpNonce)) continue
                            if (udpNonce > lastHandledProbeNonce) lastHandledProbeNonce = udpNonce
                            val pcIp = packet.address.hostAddress ?: continue
                            Log.i(TAG, "⚡ Fast LAN UDP Beacon detected from PC ($pcIp)! Initiating instant LAN connect...")
                            cacheLastKnownPcIp(pcIp)
                            acquireTransientWakeLock(10000L)
                            onStatusUpdate?.invoke("Fast LAN Link ($pcIp)")
                            stopPassiveListening()
                            connectTunnelWebSocket("ws://$pcIp:2018/ws-phone")
                            return@launch
                        }
                    }
                } catch (e: Exception) {
                    if (e is CancellationException) break
                    Log.d(TAG, "LAN UDP Sniffer notice: ${e.message}")
                    delay(5000)
                }
            }
        }
    }

    /**
     * Tier 2: Resilient Cloudflare Long-Poll & LAN Sentinel Loop.
     * Continuously holds an HTTP Long-Poll request to Cloudflare Anycast edge (readTimeout = 24s).
     * If PC clicks 'Connect Phone' or publishes its tunnel URL, Cloudflare resolves instantly (<100ms).
     * Also probes local PC IP on each cycle for instant <10ms LAN direct connection.
     */
    private fun startWanBrokerSentinelLoop(pin: String) {
        if (wanStreamJob?.isActive == true) return
        wanStreamJob?.cancel()
        wanStreamJob = scope.launch(Dispatchers.IO) {
            Log.i(TAG, "🌐 Starting Cloudflare & Firebase Broker Sentinel for PIN $pin")
            startFirebaseSseStream(pin)

            var backoffMs = 3000L
            while (isActive && !isExplicitlyDisconnected) {
                // If actively connected, maintain long sleep to save battery
                if (isConnected()) {
                    delay(20000L)
                    continue
                }

                // If connecting handshake is in progress, wait
                if (isConnecting.get()) {
                    delay(3000L)
                    continue
                }

                if (isBlockedCooldownActive()) {
                    delay(30000L)
                    continue
                }

                // Fast Direct USB Loopback, Direct URL / Tailscale, and LAN Probe
                probeUsbCableLoopback(pin)
                probeDirectUrl(pin)
                probeLastKnownPcIp(pin)

                // Periodic Custom WAN Broker probe (only when user configured relay hosts)
                try {
                    val signal = resolveTunnelSignal(pin)
                    if (signal != null && signal.url.isNotBlank() && !isConnected() && !isConnecting.get()) {
                        if (isBlockedCooldownActive(signal.probeNonce)) {
                            delay(30000L)
                            continue
                        }
                        Log.i(TAG, "⚡ Disconnected phone detected active tunnel: ${signal.url}. Connecting via WAN...")
                        if (signal.probeNonce > 0L) {
                            lastHandledProbeNonce = signal.probeNonce
                        }
                        lastConnectedUrl = signal.url
                        acquireTransientWakeLock(15000L)
                        onStatusUpdate?.invoke("Connecting via WAN...")
                        activeTunnelUrl = signal.url
                        connectTunnelWebSocket(signal.url)
                        delay(4000L)
                        continue
                    }
                    backoffMs = if (isAppInForeground) 2500L else 6000L
                } catch (e: Exception) {
                    if (e is CancellationException) break
                    val msg = e.message ?: ""
                    Log.d(TAG, "Broker sentinel notice: $msg")
                    backoffMs = if (isAppInForeground) 3000L else 10000L
                }

                if (isActive && !isConnected()) {
                    delay(backoffMs)
                }
            }
        }
    }

    private fun startFirebaseSseStream(pin: String) {
        val firebaseHost = getFirebaseDbHost(appContext)
        if (firebaseHost.isBlank()) return
        firebaseSseJob?.cancel()
        firebaseSseJob = scope.launch(Dispatchers.IO) {
            Log.i(TAG, "🔥 Opening Persistent Firebase RTDB SSE Stream for PIN $pin...")
            while (isActive && !isExplicitlyDisconnected) {
                if (isConnected()) {
                    delay(15000L)
                    continue
                }
                var call: Call? = null
                try {
                    val request = Request.Builder()
                        .url("https://$firebaseHost/pins/testcnnct_$pin.json")
                        .header("Accept", "text/event-stream")
                        .header("Cache-Control", "no-cache")
                        .build()

                    call = sseClient.newCall(request)
                    wanStreamCall = call
                    val response = call.execute()

                    if (response.isSuccessful) {
                        Log.i(TAG, "🟢 Firebase SSE Stream connected on 5G/WAN! Listening for instant PC wake pings...")
                        response.body?.byteStream()?.bufferedReader()?.use { reader ->
                            while (isActive && !isExplicitlyDisconnected) {
                                val line = reader.readLine() ?: break
                                val l = line.trim()
                                if (l.startsWith("data:")) {
                                    val dataJson = l.removePrefix("data:").trim()
                                    if (dataJson.isNotBlank() && dataJson != "null") {
                                        val signal = parseTunnelSignal(dataJson)
                                        if (signal != null && signal.url.isNotBlank() && !isConnected() && !isConnecting.get()) {
                                            if (isBlockedCooldownActive(signal.probeNonce)) continue
                                            if (signal.probeNonce > lastHandledProbeNonce) lastHandledProbeNonce = signal.probeNonce
                                            Log.i(TAG, "⚡ Instant Firebase SSE wake-up signal received! Connecting to ${signal.url}...")
                                            acquireTransientWakeLock(15000L)
                                            activeTunnelUrl = signal.url
                                            connectTunnelWebSocket(signal.url)
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        Log.w(TAG, "Firebase SSE notice: HTTP ${response.code}")
                    }
                } catch (e: Exception) {
                    if (e is CancellationException) break
                    Log.d(TAG, "Firebase SSE notice: ${e.message}. Reconnecting in 3s...")
                } finally {
                    try { call?.cancel() } catch (_: Exception) {}
                    wanStreamCall = null
                }
                if (isActive && !isExplicitlyDisconnected && !isConnected()) {
                    delay(3000L)
                }
            }
        }
    }

    private fun queryFirebaseTunnelSignal(pin: String): TunnelSignal? {
        val firebaseHost = getFirebaseDbHost(appContext)
        if (firebaseHost.isBlank()) return null
        try {
            val url = URL("https://$firebaseHost/pins/testcnnct_$pin.json")
            val conn = (url.openConnection() as HttpsURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 3000
                readTimeout = 4000
            }
            if (conn.responseCode in 200..299) {
                val text = conn.inputStream.bufferedReader().use { it.readText() }.trim()
                conn.disconnect()
                if (text.isNotBlank() && text != "null") {
                    return parseTunnelSignal(text)
                }
            } else {
                conn.disconnect()
            }
        } catch (e: Exception) {
            Log.d(TAG, "Firebase query notice: ${e.message}")
        }
        return null
    }

    private fun queryWorkerTunnelSignal(pin: String): TunnelSignal? {
        val signalHost = getSignalHost(appContext)
        if (signalHost.isBlank()) return null
        try {
            val url = URL("https://$signalHost/sig/testcnnct_$pin/phone")
            val conn = (url.openConnection() as HttpsURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 4000
                readTimeout = 8000
            }
            if (conn.responseCode in 200..299) {
                val text = conn.inputStream.bufferedReader().use { it.readText() }.trim()
                conn.disconnect()
                if (text.isNotBlank() && text != "null") {
                    return parseTunnelSignal(text)
                }
            } else {
                conn.disconnect()
            }
        } catch (e: Exception) {
            Log.d(TAG, "Worker query notice: ${e.message}")
        }
        return null
    }

    fun parseTunnelSignal(rawText: String): TunnelSignal? {
        val trimmed = rawText.trim()
        if (trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) {
            return TunnelSignal(url = trimmed)
        }
        return try {
            val root = gson.fromJson(trimmed, JsonObject::class.java) ?: return null
            var targetObj = root
            if (root.has("data") && root.get("data").isJsonObject) {
                targetObj = root.getAsJsonObject("data")
            }
            var url = ""
            var probeNonce = 0L
            var updatedAt = 0L

            if (targetObj.has("url")) url = targetObj.get("url").asString
            if (url.isBlank() && targetObj.has("tunnelUrl")) url = targetObj.get("tunnelUrl").asString
            if (targetObj.has("probeNonce")) probeNonce = targetObj.get("probeNonce").asLong
            if (targetObj.has("updatedAt")) updatedAt = targetObj.get("updatedAt").asLong

            if (url.isBlank() && targetObj.has("message")) {
                val msgElem = targetObj.get("message")
                if (msgElem.isJsonObject) {
                    val m = msgElem.asJsonObject
                    if (m.has("url")) url = m.get("url").asString
                    if (m.has("probeNonce")) probeNonce = m.get("probeNonce").asLong
                    if (m.has("updatedAt")) updatedAt = m.get("updatedAt").asLong
                }
            }

            if (url.isNotBlank()) TunnelSignal(url, probeNonce, updatedAt) else null
        } catch (_: Exception) {
            null
        }
    }

    private fun resolveTunnelSignal(pin: String): TunnelSignal? {
        // Priority 1: Google Firebase RTDB Relay (Global Anycast, <40ms, zero V8 isolate issues)
        val fbResult = queryFirebaseTunnelSignal(pin)
        if (fbResult != null && fbResult.url.isNotBlank()) {
            return fbResult
        }
        // Priority 2: Secondary Cloudflare Worker broker fallback
        val workerResult = queryWorkerTunnelSignal(pin)
        if (workerResult != null && workerResult.url.isNotBlank()) {
            return workerResult
        }
        return null
    }

    private fun queryFirebaseTunnelUrl(pin: String): String? = queryFirebaseTunnelSignal(pin)?.url

    private fun queryWorkerTunnelUrl(pin: String): String? = queryWorkerTunnelSignal(pin)?.url

    private fun resolveTunnelUrl(pin: String): String? = resolveTunnelSignal(pin)?.url
    /**
     * Probe broker in case PC tunnel is already published (with 4-attempt retry window).
     */
    private fun checkExistingBrokerSignal(pin: String) {
        scope.launch(Dispatchers.IO) {
            try {
                // Post get_tunnel once to prompt PC to publish if idle
                postSignalMessage("$pin/pc", mapOf(
                    "type" to "get_tunnel",
                    "device" to Build.MODEL,
                    "timestamp" to System.currentTimeMillis()
                ))

                // Also notify PC immediately via broker
                notifyPhoneOpened(pin)

                // Poll up to 4 iterations (spaced 1.2s) to eliminate tunnel boot race condition
                for (attempt in 1..4) {
                    if (isConnected()) break
                    val resolvedUrl = resolveTunnelUrl(pin)
                    if (!resolvedUrl.isNullOrBlank() && !isConnected()) {
                        Log.i(TAG, "Existing active tunnel detected (attempt $attempt): $resolvedUrl")
                        acquireTransientWakeLock(10000L)
                        onStatusUpdate?.invoke("Connecting via WAN...")
                        activeTunnelUrl = resolvedUrl
                        stopPassiveListening()
                        connectTunnelWebSocket(resolvedUrl)
                        break
                    }
                    if (attempt < 4 && !isConnected()) {
                        delay(1200)
                    }
                }
            } catch (_: Exception) {}
        }
    }

    fun stopPassiveListening() {
        udpJob?.cancel()
        udpJob = null
        try {
            udpSocket?.close()
        } catch (_: Exception) {}
        udpSocket = null

        wanStreamJob?.cancel()
        wanStreamJob = null
        firebaseSseJob?.cancel()
        firebaseSseJob = null
        try {
            wanStreamWebSocket?.close(1000, "Stop Passive")
        } catch (_: Exception) {}
        wanStreamWebSocket = null
        try {
            wanStreamCall?.cancel()
        } catch (_: Exception) {}
        wanStreamCall = null

        initRetryJob?.cancel()
        initRetryJob = null
        signalingJob?.cancel()
        signalingJob = null
    }

    fun extractTunnelUrl(rawText: String): String? {
        val trimmed = rawText.trim()
        if (trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) {
            return trimmed
        }
        return try {
            val root = gson.fromJson(trimmed, JsonObject::class.java) ?: return null
            if (root.has("url")) return root.get("url").asString
            if (root.has("tunnelUrl")) return root.get("tunnelUrl").asString
            if (root.has("message")) {
                val msgElem = root.get("message")
                if (msgElem.isJsonObject) {
                    val msgObj = msgElem.asJsonObject
                    if (msgObj.has("url")) return msgObj.get("url").asString
                    if (msgObj.has("tunnelUrl")) return msgObj.get("tunnelUrl").asString
                } else if (msgElem.isJsonPrimitive && msgElem.asJsonPrimitive.isString) {
                    return extractTunnelUrl(msgElem.asString)
                }
            }
            if (root.has("body")) {
                val bodyElem = root.get("body")
                if (bodyElem.isJsonObject) {
                    val bodyObj = bodyElem.asJsonObject
                    if (bodyObj.has("url")) return bodyObj.get("url").asString
                }
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    fun getLocalWifiIpAddress(): String {
        try {
            val interfaces = java.util.Collections.list(java.net.NetworkInterface.getNetworkInterfaces())
            for (intf in interfaces) {
                val name = intf.name.lowercase(java.util.Locale.ROOT)
                if (name.startsWith("wlan") || name.startsWith("eth") || name.startsWith("en")) {
                    for (addr in java.util.Collections.list(intf.inetAddresses)) {
                        if (!addr.isLoopbackAddress && addr is java.net.Inet4Address) {
                            return addr.hostAddress ?: ""
                        }
                    }
                }
            }
        } catch (_: Exception) {}
        return ""
    }

    private fun connectTunnelWebSocket(rawUrl: String) {
        synchronized(connectionLock) {
            if (isConnected()) {
                Log.d(TAG, "Already connected to PC, ignoring redundant connectTunnelWebSocket request.")
                return
            }
            if (isConnecting.get() && tunnelWebSocket != null) {
                Log.d(TAG, "Connection handshake already in progress, ignoring duplicate attempt.")
                return
            }
            isConnecting.set(true)
        }

        // Pause LAN UDP sniffer while connection attempt is made, keeping WAN sentinel alive
        udpJob?.cancel()
        udpJob = null
        try { udpSocket?.close() } catch (_: Exception) {}
        udpSocket = null
        val cleanUrl = rawUrl.trim()
        val ipMatch = Regex("(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})").find(cleanUrl)?.value
        if (ipMatch != null) {
            cacheLastKnownPcIp(ipMatch)
        }
        val baseUrl = normalizeHttpUrl(cleanUrl)
        val wsUrl = (if (baseUrl.startsWith("https://", ignoreCase = true)) {
            baseUrl.replace("https://", "wss://", ignoreCase = true)
        } else if (baseUrl.startsWith("http://", ignoreCase = true)) {
            baseUrl.replace("http://", "ws://", ignoreCase = true)
        } else {
            baseUrl
        }).trimEnd('/') + (if (!baseUrl.endsWith("/ws-phone")) "/ws-phone" else "")

        Log.i(TAG, "Opening Full-Duplex Host WebSocket: $wsUrl")
        onStatusUpdate?.invoke("Connecting to PC...")

        try {
            val request = Request.Builder().url(wsUrl).build()
            val socket = okHttpClient.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (tunnelWebSocket !== webSocket) {
                        Log.d(TAG, "Ignoring onOpen from stale/superseded WebSocket")
                        try { webSocket.close(1000, "Superseded") } catch (_: Exception) {}
                        return
                    }
                    Log.i(TAG, "🟢 WebSocket Connected to PC! Dispatching pair_request handshake...")
                    onStatusUpdate?.invoke("Authenticating with PC...")

                    // Dispatch instant pair_request to authenticate with PC
                    val wifiIp = getLocalWifiIpAddress()
                    val identity = getDeviceIdentityPayload(appContext)
                    val handshake = mutableMapOf<String, Any>(
                        "type" to "pair_request",
                        "pin" to currentPin,
                        "deviceName" to "${Build.MANUFACTURER} ${Build.MODEL}",
                        "deviceToken" to (appContext?.let { PcRemoteClient.getDeviceToken(it) } ?: ""),
                        "protocolVersion" to 2,
                        "supportsSplitChannels" to true,
                        "hasTrackingMedia" to (appContext?.let { AppTrackingMediaManager.isSupported(it) } ?: false),
                        "identity" to identity
                    )
                    for ((k, v) in identity) {
                        handshake[k] = v
                    }
                    if (wifiIp.isNotBlank()) {
                        handshake["lanIp"] = wifiIp
                    }
                    webSocket.send(gson.toJson(handshake))
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (tunnelWebSocket !== webSocket) return
                    try {
                        val root = gson.fromJson(text, JsonObject::class.java)
                        val type = root?.get("type")?.asString ?: root?.get("action")?.asString ?: ""

                        // Immediately respond to PC on-demand probe ping
                        if (type == "ping") {
                            val ts = root?.get("timestamp")?.asLong ?: System.currentTimeMillis()
                            webSocket.send(gson.toJson(mapOf("type" to "pong", "timestamp" to ts)))
                            return
                        }

                        if (type == "pair_response") {
                            val success = root?.get("success")?.asBoolean ?: false
                            if (success) {
                                releaseTransientWakeLock()
                                blockedUntilMs = 0L
                                blockedConsecutiveHits = 0
                                isTunnelConnected.set(true)
                                isConnecting.set(false)
                                reconnectAttempts = 0
                                reconnectJob?.cancel()
                                connectionTimeoutJob?.cancel()
                                connectionTimeoutJob = null
                                stopPassiveListening()

                                val deviceToken = root?.get("deviceToken")?.asString ?: ""
                                val rawPcName = root?.get("pcName")?.asString?.trim() ?: ""
                                val pcName = if (rawPcName.isBlank() || rawPcName.contains("integ", ignoreCase = true)) {
                                    "Workstation"
                                } else {
                                    rawPcName
                                }
                                if (deviceToken.isNotBlank() && appContext != null) {
                                    PcRemoteClient.setDeviceToken(appContext!!, deviceToken, pcName)
                                }
                                Log.i(TAG, "✅ Pair handshake accepted by PC ($pcName)!")
                                onStatusUpdate?.invoke("🟢 Connected")
                                onConnected?.invoke()
                                TailConnectService.instance?.pushTelemetry()
                                TailConnectService.instance?.pushSavedMacros()
                                TailConnectService.instance?.pushAppAliasStatus()
                                TailConnectService.instance?.pushBlockedNumbers()
                                TailConnectService.instance?.pushContactsChunked()
                            } else {
                                releaseTransientWakeLock()
                                val msg = root?.get("message")?.asString ?: "Pairing failed"
                                val isBlocked = root?.get("blocked")?.asBoolean == true || msg.contains("block", ignoreCase = true)
                                val blockedNonce = root?.get("blockedNonce")?.asLong ?: 0L
                                if (isBlocked) {
                                    applyBlockedCooldown(blockedNonce)
                                }
                                Log.w(TAG, "❌ Pair handshake rejected: $msg")
                                isTunnelConnected.set(false)
                                isConnecting.set(false)
                                lastConnectedUrl = ""
                                try { webSocket.close(if (isBlocked) 4003 else 1008, "Pairing rejected: $msg") } catch (_: Exception) {}
                                onError?.invoke(msg)
                                onStatusUpdate?.invoke(if (isBlocked) "Device blocked by PC controller" else "Pairing rejected: $msg")
                            }
                        }
                    } catch (_: Exception) {}

                    onControlMessage?.invoke(text)
                    TailConnectService.handleRemoteControlMessage(text)
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    if (tunnelWebSocket !== webSocket) return
                    onVideoFrame?.invoke(bytes.toByteArray())
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    if (tunnelWebSocket !== webSocket) {
                        try { webSocket.close(1000, null) } catch (_: Exception) {}
                        return
                    }
                    Log.d(TAG, "Tunnel WebSocket closing ($code): $reason")
                    releaseTransientWakeLock()
                    webSocket.close(1000, null)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (tunnelWebSocket !== webSocket) {
                        Log.d(TAG, "Ignoring onClosed from stale/superseded WebSocket ($code): $reason")
                        return
                    }
                    Log.i(TAG, "Tunnel WebSocket closed ($code): $reason")
                    releaseTransientWakeLock()
                    isTunnelConnected.set(false)
                    tunnelWebSocket = null
                    isConnecting.set(false)
                    lastConnectedUrl = ""
                    onDisconnected?.invoke()

                    if (code == 4003 && blockedUntilMs <= System.currentTimeMillis()) {
                        applyBlockedCooldown()
                    }
                    if (!isExplicitlyDisconnected && (currentPin.isNotBlank() || getDirectUrl(appContext).isNotBlank())) {
                        if (isBlockedCooldownActive()) {
                            onStatusUpdate?.invoke("Blocked by PC controller (standby cooldown)")
                        } else {
                            handleUnexpectedDisconnect("Socket closed ($code)")
                        }
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (tunnelWebSocket !== webSocket) {
                        Log.d(TAG, "Ignoring onFailure from stale/superseded WebSocket: ${t.message}")
                        return
                    }
                    Log.w(TAG, "Tunnel WebSocket failure: ${t.message}")
                    releaseTransientWakeLock()
                    isTunnelConnected.set(false)
                    tunnelWebSocket = null
                    isConnecting.set(false)
                    lastConnectedUrl = ""
                    onDisconnected?.invoke()

                    if (!isExplicitlyDisconnected && (currentPin.isNotBlank() || getDirectUrl(appContext).isNotBlank())) {
                        handleUnexpectedDisconnect("Connect failure: ${t.message}")
                    }
                }
            })
            tunnelWebSocket = socket
        } catch (e: Exception) {
            Log.e(TAG, "Error initiating WebSocket: ${e.message}")
            releaseTransientWakeLock()
            isConnecting.set(false)
            onError?.invoke("Failed to open WebSocket: ${e.message}")
        }
    }

    private fun handleUnexpectedDisconnect(reason: String) {
        releaseTransientWakeLock()
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            while (isActive && !isExplicitlyDisconnected && !isConnected()) {
                reconnectAttempts++
                val delayMs = when {
                    reconnectAttempts == 1 -> 1200L
                    reconnectAttempts == 2 -> 2500L
                    reconnectAttempts <= 5 -> 5000L
                    else -> 10000L
                }
                Log.i(TAG, "🔄 Auto-reconnect attempt $reconnectAttempts in ${delayMs}ms (Reason: $reason)...")
                onStatusUpdate?.invoke("Reconnecting... ($reconnectAttempts)")
                delay(delayMs)
                if (isExplicitlyDisconnected || isConnected()) return@launch

                val ctx = appContext
                if (ctx != null) {
                    if (currentPin.isNotBlank()) {
                        probeUsbCableLoopback(currentPin)
                        probeLastKnownPcIp(currentPin)
                    }
                    probeDirectUrl(currentPin)
                    if (currentPin.isNotBlank()) {
                        val signal = resolveTunnelSignal(currentPin)
                        if (signal != null && signal.url.isNotBlank() && !isConnected() && !isConnecting.get()) {
                            connectTunnelWebSocket(signal.url)
                            break
                        }
                    }
                }
                // Ensure passive background sentinel stays alive
                if (wanStreamJob?.isActive != true && currentPin.isNotBlank()) {
                    startWanBrokerSentinelLoop(currentPin)
                }
            }
        }
    }

    fun sendControl(text: String): Boolean {
        val ws = tunnelWebSocket
        return if (ws != null && isTunnelConnected.get()) {
            ws.send(text)
        } else {
            false
        }
    }

    private const val MAX_VIDEO_QUEUE_BYTES = 98304L // ~96KB cap allows concurrent Screen + Camera frames without bufferbloat

    fun isNetworkBusy(): Boolean {
        val ws = tunnelWebSocket ?: return true
        return !isTunnelConnected.get() || ws.queueSize() > MAX_VIDEO_QUEUE_BYTES
    }

    fun sendBinary(bytes: ByteArray): Boolean {
        val ws = tunnelWebSocket ?: return false
        if (!isTunnelConnected.get()) return false
        // Bounded queue: drop only when backlogged so Screen and Camera streams can interleave at low latency.
        if (ws.queueSize() > MAX_VIDEO_QUEUE_BYTES) {
            return false
        }
        return ws.send(bytes.toByteString())
    }

    fun disconnect() {
        isExplicitlyDisconnected = true
        releaseTransientWakeLock()
        stopPassiveListening()
        val pin = currentPin
        if (pin.isNotBlank()) {
            scope.launch(Dispatchers.IO) {
                postSignalMessage("$pin/pc", mapOf("type" to "session_close"))
            }
        }
        try {
            tunnelWebSocket?.close(1000, "Disconnect requested")
        } catch (_: Exception) {}
        tunnelWebSocket = null
        isTunnelConnected.set(false)
        isConnecting.set(false)
        onDisconnected?.invoke()
    }

    private fun cleanupSession() {
        connectionTimeoutJob?.cancel()
        connectionTimeoutJob = null
        stopPassiveListening()
        activeTunnelUrl = ""
        try {
            tunnelWebSocket?.close(1000, "New connect session")
        } catch (_: Exception) {}
        tunnelWebSocket = null
        isTunnelConnected.set(false)
    }

    private fun postSignalMessage(endpoint: String, data: Map<String, Any>) {
        val signalHost = getSignalHost(appContext)
        if (signalHost.isBlank()) return
        try {
            val jsonStr = gson.toJson(data)
            val jsonBytes = jsonStr.toByteArray(Charsets.UTF_8)
            val targetEndpoint = if (endpoint.startsWith("testcnnct_")) endpoint else "testcnnct_$endpoint"
            val url = URL("https://$signalHost/sig/$targetEndpoint")
            val conn = (url.openConnection() as HttpsURLConnection).apply {
                requestMethod = "POST"
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("Content-Length", jsonBytes.size.toString())
                connectTimeout = 4000
                readTimeout = 4000
                doOutput = true
            }
            conn.outputStream.use { os ->
                os.write(jsonBytes)
                os.flush()
            }
            conn.responseCode
            conn.disconnect()
        } catch (e: Exception) {
            Log.w(TAG, "Notice posting signal message: ${e.message}")
        }
    }
}
