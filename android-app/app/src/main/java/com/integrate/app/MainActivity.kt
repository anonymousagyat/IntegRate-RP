package com.integrate.app

import android.Manifest
import android.app.AlertDialog
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.PowerManager
import android.provider.Settings
import android.text.TextUtils
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : AppCompatActivity() {

    companion object {
        private const val RC_STANDARD_PERMS = 201
        private const val RC_CAMERA_ONLY = 202
        private const val RC_AUDIO_ONLY = 203
        private const val RC_SMS_ONLY = 204
        private const val RC_NOTIFICATION_ONLY = 205
    }

    private lateinit var tvPermSummaryCount: TextView

    private lateinit var rowPermAccessibility: View
    private lateinit var tvPermAccessibilityStatus: TextView

    private lateinit var rowPermStorage: View
    private lateinit var tvPermStorageStatus: TextView

    private lateinit var rowPermNotification: View
    private lateinit var tvPermNotificationStatus: TextView

    private lateinit var rowPermBattery: View
    private lateinit var tvPermBatteryStatus: TextView

    private lateinit var rowPermCamera: View
    private lateinit var tvPermCameraStatus: TextView

    private lateinit var rowPermAudio: View
    private lateinit var tvPermAudioStatus: TextView

    private lateinit var rowPermSms: View
    private lateinit var tvPermSmsStatus: TextView

    private lateinit var btnGrantAllPerms: Button
    private lateinit var btnOpenSettingsPair: Button

    private var hasPromptedOnLaunch = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Stark pure black status bar and navigation bar
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes.layoutInDisplayCutoutMode =
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK

        setContentView(R.layout.activity_main)

        // Window Insets Padding
        val rootScrollHost = findViewById<View>(R.id.rootScrollHost)
        val llHostContent = findViewById<View>(R.id.llHostContent)
        ViewCompat.setOnApplyWindowInsetsListener(rootScrollHost) { _, insets ->
            val statusBar = insets.getInsets(WindowInsetsCompat.Type.statusBars() or WindowInsetsCompat.Type.displayCutout())
            val navBar = insets.getInsets(WindowInsetsCompat.Type.navigationBars())
            val density = resources.displayMetrics.density
            val padH = (24 * density).toInt()
            val padTop = statusBar.top + (20 * density).toInt()
            val padBottom = navBar.bottom + (32 * density).toInt()
            llHostContent.setPadding(padH, padTop, padH, padBottom)
            insets
        }

        initViews()
        setupListeners()
        ensureDaemonRunning()

        // Prompt missing permissions on first startup
        if (!hasPromptedOnLaunch) {
            hasPromptedOnLaunch = true
            promptNextMissingPermission(isInitialLaunch = true)
        }
    }

    override fun onResume() {
        super.onResume()
        TestcnnctManager.isAppInForeground = true
        updatePermissionStatus()
        if (PcRemoteClient.isPaired(this) && !PcRemoteClient.isConnected()) {
            PcRemoteClient.connect(this)
        }
    }

    override fun onPause() {
        super.onPause()
        TestcnnctManager.isAppInForeground = false
    }

    private fun initViews() {
        tvPermSummaryCount = findViewById(R.id.tvPermSummaryCount)

        rowPermAccessibility = findViewById(R.id.rowPermAccessibility)
        tvPermAccessibilityStatus = findViewById(R.id.tvPermAccessibilityStatus)

        rowPermStorage = findViewById(R.id.rowPermStorage)
        tvPermStorageStatus = findViewById(R.id.tvPermStorageStatus)

        rowPermNotification = findViewById(R.id.rowPermNotification)
        tvPermNotificationStatus = findViewById(R.id.tvPermNotificationStatus)

        rowPermBattery = findViewById(R.id.rowPermBattery)
        tvPermBatteryStatus = findViewById(R.id.tvPermBatteryStatus)

        rowPermCamera = findViewById(R.id.rowPermCamera)
        tvPermCameraStatus = findViewById(R.id.tvPermCameraStatus)

        rowPermAudio = findViewById(R.id.rowPermAudio)
        tvPermAudioStatus = findViewById(R.id.tvPermAudioStatus)

        rowPermSms = findViewById(R.id.rowPermSms)
        tvPermSmsStatus = findViewById(R.id.tvPermSmsStatus)

        btnGrantAllPerms = findViewById(R.id.btnGrantAllPerms)
        btnOpenSettingsPair = findViewById(R.id.btnOpenSettingsPair)
    }

    private fun setupListeners() {
        btnGrantAllPerms.setOnClickListener {
            promptNextMissingPermission(isInitialLaunch = false)
        }

        btnOpenSettingsPair.setOnClickListener {
            startActivity(Intent(this, SettingsActivity::class.java))
        }

        // 1. Accessibility
        rowPermAccessibility.setOnClickListener {
            if (!isAccessibilityServiceEnabled()) {
                showAccessibilityPromptDialog()
            } else {
                Toast.makeText(this, "Accessibility is already active", Toast.LENGTH_SHORT).show()
            }
        }

        // 2. Storage / All Files
        rowPermStorage.setOnClickListener {
            if (!isStorageGranted()) {
                showStoragePromptDialog()
            } else {
                Toast.makeText(this, "All Files Access is already active", Toast.LENGTH_SHORT).show()
            }
        }

        // 3. Notification
        rowPermNotification.setOnClickListener {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), RC_NOTIFICATION_ONLY)
                } else {
                    Toast.makeText(this, "Notifications are already active", Toast.LENGTH_SHORT).show()
                }
            } else {
                Toast.makeText(this, "Notifications active by default", Toast.LENGTH_SHORT).show()
            }
        }

        // 4. Battery Optimization
        rowPermBattery.setOnClickListener {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            if (!pm.isIgnoringBatteryOptimizations(packageName)) {
                requestBatteryOptimization()
            } else {
                Toast.makeText(this, "Battery optimization is already unrestricted", Toast.LENGTH_SHORT).show()
            }
        }

        // 5. Camera
        rowPermCamera.setOnClickListener {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.CAMERA), RC_CAMERA_ONLY)
            } else {
                Toast.makeText(this, "Camera access is already active", Toast.LENGTH_SHORT).show()
            }
        }

        // 6. Audio
        rowPermAudio.setOnClickListener {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.RECORD_AUDIO), RC_AUDIO_ONLY)
            } else {
                Toast.makeText(this, "Microphone access is already active", Toast.LENGTH_SHORT).show()
            }
        }

        // 7. SMS
        rowPermSms.setOnClickListener {
            val missing = getMissingSmsPermissions()
            if (missing.isNotEmpty()) {
                ActivityCompat.requestPermissions(this, missing.toTypedArray(), RC_SMS_ONLY)
            } else {
                Toast.makeText(this, "Phone and SMS relay are already active", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun ensureDaemonRunning() {
        val pin = PcRemoteClient.getPin(this).trim()
        val serviceIntent = Intent(this, TailConnectService::class.java)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(serviceIntent)
            } else {
                startService(serviceIntent)
            }
        } catch (e: Exception) {
            Toast.makeText(this, "Host Daemon Notice: ${e.message}", Toast.LENGTH_LONG).show()
        }
        if (pin.length == 6) {
            AnoWebRtcManager.startZeroDrainListening(this, pin)
        } else if (AnoWebRtcManager.getDirectUrl(this).isNotBlank()) {
            PcRemoteClient.connect(this)
        }
    }

    private fun promptNextMissingPermission(isInitialLaunch: Boolean) {
        val standardMissing = getMissingStandardPermissions()
        if (standardMissing.isNotEmpty()) {
            ActivityCompat.requestPermissions(this, standardMissing.toTypedArray(), RC_STANDARD_PERMS)
            return
        }

        if (!isStorageGranted()) {
            showStoragePromptDialog()
            return
        }

        if (!isAccessibilityServiceEnabled()) {
            showAccessibilityPromptDialog()
            return
        }

        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        if (!pm.isIgnoringBatteryOptimizations(packageName)) {
            requestBatteryOptimization()
            return
        }

        updatePermissionStatus()
        if (!isInitialLaunch) {
            Toast.makeText(this, "All permissions are configured", Toast.LENGTH_SHORT).show()
        }
    }

    private fun getMissingStandardPermissions(): List<String> {
        val list = mutableListOf(
            Manifest.permission.CAMERA,
            Manifest.permission.RECORD_AUDIO,
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION,
            Manifest.permission.READ_SMS,
            Manifest.permission.RECEIVE_SMS,
            Manifest.permission.SEND_SMS,
            Manifest.permission.CALL_PHONE
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            list.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        return list.filter { ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED }
    }

    private fun getMissingSmsPermissions(): List<String> {
        val list = listOf(
            Manifest.permission.READ_SMS,
            Manifest.permission.RECEIVE_SMS,
            Manifest.permission.SEND_SMS,
            Manifest.permission.CALL_PHONE
        )
        return list.filter { ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED }
    }

    private fun isStorageGranted(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        }
    }

    private fun isAccessibilityServiceEnabled(): Boolean {
        val expectedComponentName = ComponentName(this, RemoteAccessibilityService::class.java).flattenToString()
        val enabledServices = Settings.Secure.getString(
            contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        ) ?: return false
        val colonSplitter = TextUtils.SimpleStringSplitter(':')
        colonSplitter.setString(enabledServices)
        while (colonSplitter.hasNext()) {
            val componentName = colonSplitter.next()
            if (componentName.equals(expectedComponentName, ignoreCase = true)) {
                return true
            }
        }
        return false
    }

    private fun showStoragePromptDialog() {
        AlertDialog.Builder(this)
            .setTitle("All Files Access Required")
            .setMessage("Allow file management access so your PC controller can browse, view, and transfer files.")
            .setPositiveButton("Grant Access") { _, _ ->
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    try {
                        val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
                            data = Uri.parse("package:$packageName")
                        }
                        startActivity(intent)
                    } catch (_: Exception) {
                        startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
                    }
                } else {
                    ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE), 209)
                }
            }
            .setNegativeButton("Later", null)
            .show()
    }

    private fun showAccessibilityPromptDialog() {
        AlertDialog.Builder(this)
            .setTitle("Accessibility Service Required")
            .setMessage("Required for remote touches, swipes, typing, and navigation from your PC controller.\n\nTap 'Open Settings', select 'Integ®ate-RP Remote Control', and turn it ON.")
            .setPositiveButton("Open Settings") { _, _ ->
                try {
                    startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                } catch (_: Exception) {
                    Toast.makeText(this, "Could not open Accessibility Settings", Toast.LENGTH_SHORT).show()
                }
            }
            .setNegativeButton("Later", null)
            .show()
    }

    private fun requestBatteryOptimization() {
        try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:$packageName")
            }
            startActivity(intent)
        } catch (_: Exception) {}
    }

    private fun setStatusView(view: TextView, isActive: Boolean) {
        if (isActive) {
            view.text = "ACTIVE"
            view.setBackgroundResource(R.drawable.bg_status_active_bw)
            view.setTextColor(Color.parseColor("#888888"))
        } else {
            view.text = "ENABLE"
            view.setBackgroundResource(R.drawable.bg_btn_outline_white)
            view.setTextColor(Color.WHITE)
        }
    }

    private fun updatePermissionStatus() {
        var activeCount = 0

        // 1. Accessibility
        val a11y = isAccessibilityServiceEnabled()
        if (a11y) activeCount++
        setStatusView(tvPermAccessibilityStatus, a11y)

        // 2. Storage
        val storage = isStorageGranted()
        if (storage) activeCount++
        setStatusView(tvPermStorageStatus, storage)

        // 3. Notification
        val notif = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else true
        if (notif) activeCount++
        setStatusView(tvPermNotificationStatus, notif)

        // 4. Battery Optimization
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val battery = pm.isIgnoringBatteryOptimizations(packageName)
        if (battery) activeCount++
        setStatusView(tvPermBatteryStatus, battery)

        // 5. Camera
        val camera = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (camera) activeCount++
        setStatusView(tvPermCameraStatus, camera)

        // 6. Audio
        val audio = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (audio) activeCount++
        setStatusView(tvPermAudioStatus, audio)

        // 7. SMS
        val sms = ContextCompat.checkSelfPermission(this, Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED
        if (sms) activeCount++
        setStatusView(tvPermSmsStatus, sms)

        tvPermSummaryCount.text = "$activeCount/7 Active"

        if (activeCount == 7) {
            btnGrantAllPerms.text = "ALL PERMISSIONS CONFIGURED"
            btnGrantAllPerms.isEnabled = false
            btnGrantAllPerms.alpha = 0.4f
        } else {
            btnGrantAllPerms.text = "GRANT ALL PERMISSIONS (${7 - activeCount} LEFT)"
            btnGrantAllPerms.isEnabled = true
            btnGrantAllPerms.alpha = 1.0f
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        updatePermissionStatus()

        if (requestCode == RC_STANDARD_PERMS) {
            if (!isStorageGranted()) {
                showStoragePromptDialog()
            } else if (!isAccessibilityServiceEnabled()) {
                showAccessibilityPromptDialog()
            }
        }
    }
}
