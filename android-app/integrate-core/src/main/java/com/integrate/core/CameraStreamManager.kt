package com.integrate.core

import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.ImageFormat
import android.hardware.camera2.*
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.util.Size
import androidx.core.content.ContextCompat

object CameraStreamManager {

    private const val TAG = "CameraStreamManager"
    private const val MAX_OPEN_RETRIES = 4
    private const val RETRY_DELAY_MS = 50L // Fast 50ms recovery vs legacy 400ms sleep

    private var cameraManager: CameraManager? = null
    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null

    private var backgroundThread: HandlerThread? = null
    private var backgroundHandler: Handler? = null

    // Monotonic Session Generation Counter to eliminate zombie retries and stale callbacks
    @Volatile
    private var currentSessionId = 0L

    // Fast reactive hook called the exact millisecond the Camera2 HAL confirms hardware closure
    @Volatile
    private var onDeviceClosedAction: (() -> Unit)? = null

    // Pre-cached sensor IDs & preview resolutions (0ms lookup, avoids IPC Binder roundtrips on flip)
    @Volatile private var cachedRearCameraId: String? = null
    @Volatile private var cachedFrontCameraId: String? = null
    @Volatile private var cachedRearOptimalSize: Size? = null
    @Volatile private var cachedFrontOptimalSize: Size? = null

    private var onFrameCallback: ((ByteArray) -> Unit)? = null
    var onCameraStateChanged: ((isStreaming: Boolean, isFront: Boolean) -> Unit)? = null
    var onCameraError: ((message: String) -> Unit)? = null

    private var currentFacingFront = false
    private var isTorchEnabled = false

    var isStreaming = false
        private set

    fun isFacingFront(): Boolean = currentFacingFront
    fun isTorchOn(): Boolean = isTorchEnabled

    private fun startBackgroundThread() {
        if (backgroundThread == null) {
            backgroundThread = HandlerThread("TestcnnctCameraBackground").apply { start() }
            backgroundHandler = Handler(backgroundThread!!.looper)
        }
    }

    private fun stopBackgroundThread() {
        backgroundThread?.quitSafely()
        try {
            backgroundThread?.join(500L)
        } catch (_: Exception) {}
        backgroundThread = null
        backgroundHandler = null
    }

    private var lastFrameTime = 0L
    private const val MIN_FRAME_INTERVAL_MS = 33L // ~30 FPS for silky-smooth sub-50ms live preview

    fun preloadMetadata(context: Context) {
        try {
            val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
            ensureMetadataInitialized(manager)
        } catch (_: Exception) {}
    }

    private fun ensureMetadataInitialized(manager: CameraManager) {
        if (cachedRearCameraId != null && cachedFrontCameraId != null) return
        try {
            val ids = manager.cameraIdList
            for (id in ids) {
                try {
                    val chars = manager.getCameraCharacteristics(id)
                    val facing = chars.get(CameraCharacteristics.LENS_FACING)
                    val map = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
                    val jpegSizes = map?.getOutputSizes(ImageFormat.JPEG) ?: emptyArray()
                    val optimalSize = chooseOptimalSize(jpegSizes, 480, 640)

                    if (facing == CameraCharacteristics.LENS_FACING_BACK && cachedRearCameraId == null) {
                        cachedRearCameraId = id
                        cachedRearOptimalSize = optimalSize
                        Log.i(TAG, "⚡ Pre-cached Rear Camera: id=$id (${optimalSize.width}x${optimalSize.height})")
                    } else if (facing == CameraCharacteristics.LENS_FACING_FRONT && cachedFrontCameraId == null) {
                        cachedFrontCameraId = id
                        cachedFrontOptimalSize = optimalSize
                        Log.i(TAG, "⚡ Pre-cached Front Camera: id=$id (${optimalSize.width}x${optimalSize.height})")
                    }
                } catch (_: Exception) {}
            }
            if (cachedRearCameraId == null) cachedRearCameraId = "0"
            if (cachedFrontCameraId == null) cachedFrontCameraId = ids.find { it != "0" } ?: "1"
            if (cachedRearOptimalSize == null) cachedRearOptimalSize = Size(640, 480)
            if (cachedFrontOptimalSize == null) cachedFrontOptimalSize = Size(640, 480)
        } catch (e: Exception) {
            Log.w(TAG, "Metadata cache initialization notice: ${e.message}")
        }
    }

    private fun getCachedCameraId(manager: CameraManager, facing: Int): String {
        ensureMetadataInitialized(manager)
        return if (facing == CameraCharacteristics.LENS_FACING_FRONT) {
            cachedFrontCameraId ?: findCameraId(manager, facing) ?: "1"
        } else {
            cachedRearCameraId ?: findCameraId(manager, facing) ?: "0"
        }
    }

    @SuppressLint("MissingPermission")
    @Synchronized
    fun startCamera(
        context: Context,
        front: Boolean = false,
        onFrame: (ByteArray) -> Unit
    ): Boolean {
        if (ContextCompat.checkSelfPermission(context, android.Manifest.permission.CAMERA)
            != PackageManager.PERMISSION_GRANTED) {
            val err = "Camera permission not granted"
            Log.e(TAG, "Cannot start camera: $err")
            onCameraError?.invoke(err)
            return false
        }

        // Release any existing hardware and advance session ID so prior callbacks are rejected
        releaseCameraHardware()
        val sessionId = ++currentSessionId

        onFrameCallback = onFrame
        currentFacingFront = front
        isTorchEnabled = false
        lastFrameTime = 0L
        startBackgroundThread()
        backgroundHandler?.removeCallbacksAndMessages(null)

        return startCameraInternal(context, front, sessionId)
    }

    @SuppressLint("MissingPermission")
    private fun startCameraInternal(
        context: Context,
        front: Boolean,
        sessionId: Long
    ): Boolean {
        if (sessionId != currentSessionId) {
            Log.i(TAG, "startCameraInternal aborted: session $sessionId superseded by $currentSessionId")
            return false
        }
        try {
            val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
            cameraManager = manager
            val targetFacing = if (front) CameraCharacteristics.LENS_FACING_FRONT else CameraCharacteristics.LENS_FACING_BACK
            val cameraId = getCachedCameraId(manager, targetFacing)

            Log.i(TAG, "Initiating camera open: id=$cameraId, facingFront=$front (session=$sessionId)")
            openCameraWithRetry(context, manager, cameraId, targetFacing, attempt = 1, sessionId = sessionId)
            return true
        } catch (e: Exception) {
            val err = "Failed to start camera: ${e.message}"
            Log.e(TAG, err)
            if (sessionId == currentSessionId) {
                onCameraError?.invoke(err)
                stopCamera()
            }
            return false
        }
    }

    @SuppressLint("MissingPermission")
    private fun openCameraWithRetry(
        context: Context,
        manager: CameraManager,
        cameraId: String,
        targetFacing: Int,
        attempt: Int,
        sessionId: Long
    ) {
        val handler = backgroundHandler ?: return
        if (sessionId != currentSessionId) {
            Log.i(TAG, "openCameraWithRetry cancelled: session $sessionId superseded by $currentSessionId")
            return
        }

        try {
            manager.openCamera(cameraId, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    Log.i(TAG, "Camera device opened: id=$cameraId (attempt $attempt, session=$sessionId)")
                    if (sessionId != currentSessionId) {
                        Log.i(TAG, "Camera opened for obsolete session $sessionId. Closing immediately.")
                        try { camera.close() } catch (_: Exception) {}
                        return
                    }
                    cameraDevice = camera
                    createSession(camera, manager, cameraId, targetFacing, sessionId)
                }

                override fun onClosed(camera: CameraDevice) {
                    Log.i(TAG, "⚡ Camera device closed by HAL: id=${camera.id}")
                    val action = onDeviceClosedAction
                    onDeviceClosedAction = null
                    action?.invoke()
                }

                override fun onDisconnected(camera: CameraDevice) {
                    Log.w(TAG, "Camera device disconnected: id=$cameraId (session=$sessionId)")
                    try { camera.close() } catch (_: Exception) {}
                    if (cameraDevice === camera) {
                        cameraDevice = null
                        isStreaming = false
                        if (sessionId == currentSessionId) {
                            onCameraStateChanged?.invoke(false, currentFacingFront)
                        }
                    }
                }

                override fun onError(camera: CameraDevice, error: Int) {
                    Log.e(TAG, "Camera open error: code=$error for id=$cameraId (attempt $attempt, session=$sessionId)")
                    try { camera.close() } catch (_: Exception) {}
                    if (cameraDevice === camera) {
                        cameraDevice = null
                    }

                    // If this session has been superseded or closed, do not schedule any retries
                    if (sessionId != currentSessionId) {
                        Log.i(TAG, "Ignoring onError for obsolete session $sessionId (current: $currentSessionId)")
                        return
                    }

                    // Transient HAL lock / in-use race condition during sensor switch
                    val isTransient = (error == ERROR_CAMERA_IN_USE || error == ERROR_MAX_CAMERAS_IN_USE || error == ERROR_CAMERA_DEVICE)
                    if (isTransient && attempt < MAX_OPEN_RETRIES) {
                        Log.i(TAG, "HAL sensor busy/releasing. Fast retry in ${RETRY_DELAY_MS}ms (attempt ${attempt + 1}/$MAX_OPEN_RETRIES, session=$sessionId)...")
                        backgroundHandler?.postDelayed({
                            openCameraWithRetry(context, manager, cameraId, targetFacing, attempt + 1, sessionId)
                        }, RETRY_DELAY_MS)
                        return
                    }

                    isStreaming = false
                    val errorDescription = when (error) {
                        ERROR_CAMERA_IN_USE -> "Camera sensor is currently in use by another service"
                        ERROR_MAX_CAMERAS_IN_USE -> "Maximum concurrent camera limit reached"
                        ERROR_CAMERA_DISABLED -> "Camera is disabled by device policy"
                        ERROR_CAMERA_DEVICE -> "Camera device busy or hardware error"
                        ERROR_CAMERA_SERVICE -> "Camera system service crashed"
                        else -> "Camera error code: $error"
                    }
                    onCameraError?.invoke(errorDescription)
                    onCameraStateChanged?.invoke(false, currentFacingFront)
                }
            }, handler)
        } catch (e: Exception) {
            Log.e(TAG, "Exception opening camera id=$cameraId: ${e.message}")
            if (sessionId != currentSessionId) return
            if (attempt < MAX_OPEN_RETRIES) {
                handler.postDelayed({
                    openCameraWithRetry(context, manager, cameraId, targetFacing, attempt + 1, sessionId)
                }, RETRY_DELAY_MS)
            } else {
                isStreaming = false
                onCameraError?.invoke("Camera access failure: ${e.message}")
                onCameraStateChanged?.invoke(false, currentFacingFront)
            }
        }
    }

    private fun createSession(
        camera: CameraDevice,
        manager: CameraManager,
        cameraId: String,
        targetFacing: Int,
        sessionId: Long
    ) {
        val handler = backgroundHandler ?: return
        if (sessionId != currentSessionId) {
            try { camera.close() } catch (_: Exception) {}
            return
        }

        try {
            ensureMetadataInitialized(manager)
            val outputSize = if (targetFacing == CameraCharacteristics.LENS_FACING_FRONT) {
                cachedFrontOptimalSize
            } else {
                cachedRearOptimalSize
            } ?: run {
                val characteristics = manager.getCameraCharacteristics(cameraId)
                val map = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
                chooseOptimalSize(map?.getOutputSizes(ImageFormat.JPEG) ?: emptyArray(), 480, 640)
            }
            Log.i(TAG, "Configuring stream resolution: ${outputSize.width}x${outputSize.height} for camera id=$cameraId (session=$sessionId)")

            // Clean ImageReader lifecycle: instantiate fresh reader with maxImages = 4
            // Reusing an ImageReader across different CameraDevices causes native BufferQueue abandonment.
            // maxImages = 4 guarantees continuous streaming without buffer starvation (1 with CPU, 1 in queue, 1 in ISP, 1 spare).
            try { imageReader?.close() } catch (_: Exception) {}
            val reader = ImageReader.newInstance(outputSize.width, outputSize.height, ImageFormat.JPEG, 4)
            imageReader = reader

            reader.setOnImageAvailableListener({ r ->
                if (sessionId != currentSessionId) {
                    try { r.acquireLatestImage()?.close() } catch (_: Exception) {}
                    return@setOnImageAvailableListener
                }

                // Zero-Latency Skip: If the network socket is busy transmitting the previous frame,
                // drop immediately without allocating memory or running pixel copies.
                if (TestcnnctManager.isNetworkBusy()) {
                    try { r.acquireLatestImage()?.close() } catch (_: Exception) {}
                    return@setOnImageAvailableListener
                }

                val image = try {
                    r.acquireLatestImage()
                } catch (e: Exception) {
                    Log.w(TAG, "Failed to acquire latest image: ${e.message}")
                    null
                } ?: return@setOnImageAvailableListener

                image.use { img ->
                    try {
                        val now = System.currentTimeMillis()
                        if (now - lastFrameTime < MIN_FRAME_INTERVAL_MS) {
                            return@use // image.use automatically releases buffer back to HAL buffer queue!
                        }
                        lastFrameTime = now

                        val buffer = img.planes[0].buffer
                        val bytes = ByteArray(buffer.remaining())
                        buffer.get(bytes)

                        if (isStreaming && sessionId == currentSessionId) {
                            onFrameCallback?.invoke(bytes)
                        }
                    } catch (e: Exception) {
                        Log.w(TAG, "Error processing camera frame: ${e.message}")
                    }
                }
            }, handler)

            val readerSurface = reader.surface
            val characteristics = manager.getCameraCharacteristics(cameraId)
            val builder = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(readerSurface)

                // Dynamic Autofocus: Front lenses are frequently fixed-focus and reject CONTINUOUS_PICTURE
                val afModes = characteristics.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES) ?: intArrayOf()
                when {
                    afModes.contains(CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE) -> {
                        set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                    }
                    afModes.contains(CaptureRequest.CONTROL_AF_MODE_AUTO) -> {
                        set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_AUTO)
                    }
                    else -> {
                        set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_OFF)
                    }
                }

                // Fast Auto-Exposure convergence
                set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)

                // Ultra-Low Latency JPEG Quality: 36% reduces wire payload to ~18-28 KB for 3x faster wire transit
                set(CaptureRequest.JPEG_QUALITY, 36.toByte())

                // Orientation: Compute sensor orientation relative to natural portrait display
                val sensorOrientation = characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
                val jpegOrientation = (sensorOrientation + 360) % 360
                set(CaptureRequest.JPEG_ORIENTATION, jpegOrientation)
            }

            camera.createCaptureSession(listOf(readerSurface), object : CameraCaptureSession.StateCallback() {
                override fun onConfigured(session: CameraCaptureSession) {
                    if (sessionId != currentSessionId || cameraDevice == null) {
                        Log.i(TAG, "Session configured for obsolete session $sessionId. Closing.")
                        try { session.close() } catch (_: Exception) {}
                        return
                    }
                    captureSession = session
                    try {
                        session.setRepeatingRequest(builder.build(), object : CameraCaptureSession.CaptureCallback() {
                            override fun onCaptureFailed(session: CameraCaptureSession, request: CaptureRequest, failure: CaptureFailure) {
                                Log.w(TAG, "Repeating capture dropped/failed: reason=${failure.reason}, frame=${failure.frameNumber}")
                            }
                            override fun onCaptureBufferLost(session: CameraCaptureSession, request: CaptureRequest, target: android.view.Surface, frameNumber: Long) {
                                Log.w(TAG, "Capture buffer lost: frame=$frameNumber")
                            }
                        }, handler)
                        isStreaming = true
                        currentFacingFront = (targetFacing == CameraCharacteristics.LENS_FACING_FRONT)
                        Log.i(TAG, "Camera capture session active (FacingFront: $currentFacingFront, session: $sessionId)")
                        onCameraStateChanged?.invoke(true, currentFacingFront)
                    } catch (e: Exception) {
                        Log.e(TAG, "Failed to start repeating capture request: ${e.message}")
                        isStreaming = false
                        onCameraError?.invoke("Failed to start preview feed: ${e.message}")
                        onCameraStateChanged?.invoke(false, currentFacingFront)
                    }
                }

                override fun onConfigureFailed(session: CameraCaptureSession) {
                    Log.e(TAG, "Camera capture session configuration failed (session: $sessionId)")
                    if (sessionId == currentSessionId) {
                        isStreaming = false
                        onCameraError?.invoke("Camera session configuration failed")
                        onCameraStateChanged?.invoke(false, currentFacingFront)
                    }
                }
            }, handler)

        } catch (e: Exception) {
            Log.e(TAG, "Failed to create camera capture session: ${e.message}")
            if (sessionId == currentSessionId) {
                isStreaming = false
                onCameraError?.invoke("Session setup error: ${e.message}")
                onCameraStateChanged?.invoke(false, currentFacingFront)
            }
        }
    }

    private fun findCameraId(manager: CameraManager, facing: Int): String? {
        val ids = try { manager.cameraIdList } catch (e: Exception) { emptyArray() }
        val isFront = (facing == CameraCharacteristics.LENS_FACING_FRONT)
        
        // Pass 1: Select backward-compatible preview camera matching requested facing
        for (id in ids) {
            try {
                val chars = manager.getCameraCharacteristics(id)
                val lensFacing = chars.get(CameraCharacteristics.LENS_FACING) ?: continue
                val caps = chars.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES) ?: intArrayOf()
                val isBackwardCompatible = caps.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_BACKWARD_COMPATIBLE)
                
                if (lensFacing == facing && isBackwardCompatible) {
                    Log.i(TAG, "Found primary backward-compatible camera id=$id (facing=$facing)")
                    return id
                }
            } catch (e: Exception) {
                Log.w(TAG, "Skipping camera id=$id check: ${e.message}")
            }
        }

        // Pass 2: Fallback matching lensFacing without backward-compatible check
        for (id in ids) {
            try {
                val chars = manager.getCameraCharacteristics(id)
                if (chars.get(CameraCharacteristics.LENS_FACING) == facing) {
                    Log.i(TAG, "Found fallback camera id=$id (facing=$facing)")
                    return id
                }
            } catch (_: Exception) {}
        }

        // Pass 3: Front camera explicit ID fallback (Standard Android front is ID 1)
        if (isFront) {
            if (ids.contains("1")) {
                Log.i(TAG, "Front lens matched standard camera ID 1")
                return "1"
            }
            val nonZero = ids.find { it != "0" }
            if (nonZero != null) {
                Log.i(TAG, "Front lens matched non-zero camera id=$nonZero")
                return nonZero
            }
            Log.e(TAG, "No front-facing camera ID identified among available cameras: ${ids.joinToString()}")
            return null
        }

        // Pass 4: Rear camera fallback
        return ids.find { it == "0" } ?: ids.firstOrNull()
    }

    private fun chooseOptimalSize(choices: Array<Size>, targetWidth: Int = 480, targetHeight: Int = 640): Size {
        if (choices.isEmpty()) return Size(640, 480)
        val targetPixels = targetWidth * targetHeight
        // Sort ascending by pixel count (smallest first)
        val sorted = choices.sortedBy { it.width * it.height }

        // Tier 1: Look for preview resolutions around 480p (~200k - 600k pixels, e.g. 640x480, 720x480, 800x600)
        val tier1 = sorted.filter {
            val p = it.width * it.height
            p in 200_000..600_000
        }
        if (tier1.isNotEmpty()) {
            return tier1.minByOrNull { Math.abs(it.width * it.height - targetPixels) }!!
        }

        // Tier 2: Look for 720p or smaller (~600k - 1M pixels, e.g. 960x540, 1024x768, 1280x720)
        val tier2 = sorted.filter {
            val p = it.width * it.height
            p in 600_001..1_000_000
        }
        if (tier2.isNotEmpty()) {
            return tier2.minByOrNull { Math.abs(it.width * it.height - targetPixels) }!!
        }

        // Tier 3: Never pick the massive 8MP/12MP still sensor size! Pick the SMALLEST available size
        return sorted.first()
    }

    @Synchronized
    fun switchCamera(context: Context, explicitFront: Boolean? = null): Boolean {
        if (onFrameCallback == null) {
            Log.w(TAG, "Cannot switch camera: onFrameCallback is null")
            return false
        }
        val newFacing = explicitFront ?: !currentFacingFront
        Log.i(TAG, "Initiating high-speed camera lens switch to: ${if (newFacing) "FRONT" else "REAR"} (explicit: $explicitFront)")

        val oldDevice = cameraDevice
        val newSessionId = ++currentSessionId
        currentFacingFront = newFacing
        isStreaming = false
        isTorchEnabled = false
        lastFrameTime = 0L // Reset throttle so first frame emits immediately!

        startBackgroundThread()
        val handler = backgroundHandler ?: return false
        handler.removeCallbacksAndMessages(null)

        // Close capture session first
        try { captureSession?.stopRepeating() } catch (_: Exception) {}
        try { captureSession?.close() } catch (_: Exception) {}
        captureSession = null

        // Close imageReader to release the native BufferQueueProducer before new device binds
        try { imageReader?.close() } catch (_: Exception) {}
        imageReader = null

        val startNextSession = {
            handler.post {
                startCameraInternal(context, newFacing, newSessionId)
            }
        }

        if (oldDevice != null) {
            // Hook reactive onClosed event (fires as soon as Camera2 HAL completes release)
            onDeviceClosedAction = {
                Log.i(TAG, "⚡ Previous camera closed by HAL. Triggering immediate open...")
                startNextSession()
            }

            // Fallback safety watchdog: if vendor HAL omits onClosed, proceed after 70ms
            handler.postDelayed({
                if (onDeviceClosedAction != null) {
                    Log.i(TAG, "Watchdog fallback opening camera (onClosed not fired within 70ms)")
                    onDeviceClosedAction = null
                    startNextSession()
                }
            }, 70L)

            // Trigger close on old device
            try { oldDevice.close() } catch (_: Exception) {}
            cameraDevice = null
        } else {
            // No camera currently open, launch immediately (0ms delay)
            startNextSession()
        }

        return true
    }

    @Synchronized
    fun toggleTorch(context: Context): Boolean {
        if (currentFacingFront) {
            Log.i(TAG, "Torch not available on front-facing lens")
            return false
        }
        try {
            val manager = cameraManager ?: (context.getSystemService(Context.CAMERA_SERVICE) as CameraManager)
            val rearCameraId = getCachedCameraId(manager, CameraCharacteristics.LENS_FACING_BACK)
            isTorchEnabled = !isTorchEnabled
            manager.setTorchMode(rearCameraId, isTorchEnabled)
            Log.i(TAG, "Torch mode set to: $isTorchEnabled")
            return isTorchEnabled
        } catch (e: Exception) {
            Log.w(TAG, "Failed to toggle torch: ${e.message}")
            return false
        }
    }

    private fun releaseCameraHardware() {
        isStreaming = false
        isTorchEnabled = false
        try {
            captureSession?.stopRepeating()
            captureSession?.close()
        } catch (_: Exception) {}
        captureSession = null

        try {
            cameraDevice?.close()
        } catch (_: Exception) {}
        cameraDevice = null

        try {
            imageReader?.close()
        } catch (_: Exception) {}
        imageReader = null
    }

    @Synchronized
    fun stopCamera() {
        ++currentSessionId
        backgroundHandler?.removeCallbacksAndMessages(null)
        releaseCameraHardware()
        stopBackgroundThread()
        isStreaming = false
        isTorchEnabled = false
        Log.i(TAG, "Camera streaming fully stopped. Hardware released.")
    }

    fun getCameraInventory(context: Context): List<Map<String, Any>> {
        val list = mutableListOf<Map<String, Any>>()
        try {
            val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
            val ids = manager.cameraIdList
            for (id in ids) {
                try {
                    val chars = manager.getCameraCharacteristics(id)
                    val facing = chars.get(CameraCharacteristics.LENS_FACING)
                    val facingStr = when (facing) {
                        CameraCharacteristics.LENS_FACING_FRONT -> "front"
                        CameraCharacteristics.LENS_FACING_BACK -> "back"
                        CameraCharacteristics.LENS_FACING_EXTERNAL -> "external"
                        else -> "unknown"
                    }
                    val orientation = chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
                    val map = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
                    val sizes = map?.getOutputSizes(ImageFormat.JPEG)?.map { "${it.width}x${it.height}" } ?: emptyList()
                    list.add(mapOf(
                        "id" to id,
                        "facing" to facingStr,
                        "orientation" to orientation,
                        "sizes" to sizes,
                        "isCurrent" to (facing == if (currentFacingFront) CameraCharacteristics.LENS_FACING_FRONT else CameraCharacteristics.LENS_FACING_BACK)
                    ))
                } catch (_: Exception) {}
            }
        } catch (e: Exception) {
            Log.w(TAG, "Error querying camera inventory: ${e.message}")
        }
        return list
    }
}
