package com.integrate.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.integrate.core.CompanionDeviceAdminReceiver
import com.integrate.core.IntegratePermissionHelper
import com.integrate.core.IntegrateRpSdk
import com.integrate.core.PcRemoteClient
import com.integrate.core.TailConnectService
import com.integrate.core.TestcnnctManager
import com.integrate.core.accessibilityServiceLabel
import com.integrate.core.hostAppLabel

/**
 * Optional standalone permissions checklist UI used by the standalone companion shell.
 */
open class IntegratePermissionsActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_ALLOW_CONTINUE = "extra_allow_continue"
        private const val TOTAL_PERMISSIONS = 10
        private const val RC_STANDARD_PERMS = 201
        private const val RC_CAMERA_ONLY = 202
        private const val RC_AUDIO_ONLY = 203
        private const val RC_SMS_ONLY = 204
        private const val RC_NOTIFICATION_ONLY = 205
        private const val RC_CONTACTS_ONLY = 206

        @JvmStatic
        fun isAccessibilityServiceEnabled(context: Context): Boolean =
            IntegratePermissionHelper.isAccessibilityServiceEnabled(context)

        @JvmStatic
        fun isStorageGranted(context: Context): Boolean =
            IntegratePermissionHelper.isStorageGranted(context)

        @JvmStatic
        fun isBatteryOptimizationIgnored(context: Context): Boolean =
            IntegratePermissionHelper.isBatteryOptimizationIgnored(context)

        @JvmStatic
        fun isInstallAppsGranted(context: Context): Boolean =
            IntegratePermissionHelper.isInstallAppsGranted(context)

        @JvmStatic
        fun areAllPermissionsGranted(context: Context): Boolean =
            IntegratePermissionHelper.areAllPermissionsGranted(context)
    }

    private lateinit var tvSubtitle: TextView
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

    private lateinit var rowPermContacts: View
    private lateinit var tvPermContactsStatus: TextView

    private lateinit var rowPermInstallApps: View
    private lateinit var tvPermInstallAppsStatus: TextView

    private lateinit var rowPermDeviceAdmin: View
    private lateinit var tvPermDeviceAdminStatus: TextView

    private lateinit var btnGrantAllPerms: Button
    private lateinit var btnPairPc: Button
    private lateinit var btnContinueToApp: Button

    private var hasPromptedOnLaunch = false
    private var lastKnownContactsGranted: Boolean? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes.layoutInDisplayCutoutMode =
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK

        setContentView(R.layout.integrate_activity_permissions)

        val rootScrollHost = findViewById<View>(R.id.integrateRootScrollHost)
        val llHostContent = findViewById<View>(R.id.integrateLlHostContent)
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

        val allowContinue = intent?.getBooleanExtra(EXTRA_ALLOW_CONTINUE, false) == true
        if (allowContinue) {
            tvSubtitle.text = "Allow background permissions so ${hostAppLabel()} can connect to your PC."
            btnContinueToApp.visibility = View.VISIBLE
        }

        if (!allowContinue && !hasPromptedOnLaunch) {
            hasPromptedOnLaunch = true
            promptNextMissingPermission(isInitialLaunch = true)
        }
    }

    override fun onResume() {
        super.onResume()
        TestcnnctManager.isAppInForeground = true
        updatePermissionStatus()
        updatePairButtonStatus()
        if (PcRemoteClient.isPaired(this) && !PcRemoteClient.isConnected()) {
            PcRemoteClient.connect(this)
        }
    }

    override fun onPause() {
        super.onPause()
        TestcnnctManager.isAppInForeground = false
    }

    private fun initViews() {
        tvSubtitle = findViewById(R.id.integrateTvSubtitle)
        tvPermSummaryCount = findViewById(R.id.integrateTvPermSummaryCount)

        rowPermAccessibility = findViewById(R.id.integrateRowPermAccessibility)
        tvPermAccessibilityStatus = findViewById(R.id.integrateTvPermAccessibilityStatus)

        rowPermStorage = findViewById(R.id.integrateRowPermStorage)
        tvPermStorageStatus = findViewById(R.id.integrateTvPermStorageStatus)

        rowPermNotification = findViewById(R.id.integrateRowPermNotification)
        tvPermNotificationStatus = findViewById(R.id.integrateTvPermNotificationStatus)

        rowPermBattery = findViewById(R.id.integrateRowPermBattery)
        tvPermBatteryStatus = findViewById(R.id.integrateTvPermBatteryStatus)

        rowPermCamera = findViewById(R.id.integrateRowPermCamera)
        tvPermCameraStatus = findViewById(R.id.integrateTvPermCameraStatus)

        rowPermAudio = findViewById(R.id.integrateRowPermAudio)
        tvPermAudioStatus = findViewById(R.id.integrateTvPermAudioStatus)

        rowPermSms = findViewById(R.id.integrateRowPermSms)
        tvPermSmsStatus = findViewById(R.id.integrateTvPermSmsStatus)

        rowPermContacts = findViewById(R.id.integrateRowPermContacts)
        tvPermContactsStatus = findViewById(R.id.integrateTvPermContactsStatus)

        rowPermInstallApps = findViewById(R.id.integrateRowPermInstallApps)
        tvPermInstallAppsStatus = findViewById(R.id.integrateTvPermInstallAppsStatus)

        rowPermDeviceAdmin = findViewById(R.id.integrateRowPermDeviceAdmin)
        tvPermDeviceAdminStatus = findViewById(R.id.integrateTvPermDeviceAdminStatus)

        btnGrantAllPerms = findViewById(R.id.integrateBtnGrantAllPerms)
        btnPairPc = findViewById(R.id.integrateBtnPairPc)
        btnContinueToApp = findViewById(R.id.integrateBtnContinueToApp)
    }

    private fun setupListeners() {
        btnGrantAllPerms.setOnClickListener {
            promptNextMissingPermission(isInitialLaunch = false)
        }

        btnPairPc.setOnClickListener {
            showPairPcDialog()
        }

        btnContinueToApp.setOnClickListener {
            finish()
        }

        rowPermAccessibility.setOnClickListener {
            if (!isAccessibilityServiceEnabled(this)) {
                showAccessibilityPromptDialog()
            } else {
                Toast.makeText(this, "Accessibility is already active", Toast.LENGTH_SHORT).show()
            }
        }

        rowPermStorage.setOnClickListener {
            if (!isStorageGranted(this)) {
                showStoragePromptDialog()
            } else {
                Toast.makeText(this, "All Files Access is already active", Toast.LENGTH_SHORT).show()
            }
        }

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

        rowPermBattery.setOnClickListener {
            if (!isBatteryOptimizationIgnored(this)) {
                requestBatteryOptimization()
            } else {
                Toast.makeText(this, "Battery optimization is already unrestricted", Toast.LENGTH_SHORT).show()
            }
        }

        rowPermCamera.setOnClickListener {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.CAMERA), RC_CAMERA_ONLY)
            } else {
                Toast.makeText(this, "Camera access is already active", Toast.LENGTH_SHORT).show()
            }
        }

        rowPermAudio.setOnClickListener {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.RECORD_AUDIO), RC_AUDIO_ONLY)
            } else {
                Toast.makeText(this, "Microphone access is already active", Toast.LENGTH_SHORT).show()
            }
        }

        rowPermSms.setOnClickListener {
            val missing = getMissingSmsPermissions()
            if (missing.isNotEmpty()) {
                ActivityCompat.requestPermissions(this, missing.toTypedArray(), RC_SMS_ONLY)
            } else {
                Toast.makeText(this, "Phone and SMS relay are already active", Toast.LENGTH_SHORT).show()
            }
        }

        rowPermContacts.setOnClickListener {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.READ_CONTACTS), RC_CONTACTS_ONLY)
            } else {
                Toast.makeText(this, "Contacts access is already active", Toast.LENGTH_SHORT).show()
            }
        }

        rowPermInstallApps.setOnClickListener {
            if (!isInstallAppsGranted(this)) {
                showInstallAppsPromptDialog()
            } else {
                Toast.makeText(this, "Install Unknown Apps permission is already active", Toast.LENGTH_SHORT).show()
            }
        }

        rowPermDeviceAdmin.setOnClickListener {
            if (!CompanionDeviceAdminReceiver.isAdminActive(this)) {
                showDeviceAdminPromptDialog()
            } else {
                Toast.makeText(this, "Device Admin protection is already active", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun ensureDaemonRunning() {
        IntegrateRpSdk.start(this)
    }

    private fun promptNextMissingPermission(isInitialLaunch: Boolean) {
        val standardMissing = getMissingStandardPermissions()
        if (standardMissing.isNotEmpty()) {
            ActivityCompat.requestPermissions(this, standardMissing.toTypedArray(), RC_STANDARD_PERMS)
            return
        }

        if (!isStorageGranted(this)) {
            showStoragePromptDialog()
            return
        }

        if (!isAccessibilityServiceEnabled(this)) {
            showAccessibilityPromptDialog()
            return
        }

        if (!isBatteryOptimizationIgnored(this)) {
            requestBatteryOptimization()
            return
        }

        if (!isInstallAppsGranted(this)) {
            showInstallAppsPromptDialog()
            return
        }

        if (!CompanionDeviceAdminReceiver.isAdminActive(this)) {
            showDeviceAdminPromptDialog()
            return
        }

        updatePermissionStatus()
        if (!isInitialLaunch) {
            Toast.makeText(this, "All permissions are configured", Toast.LENGTH_SHORT).show()
        }
    }

    private fun getMissingStandardPermissions(): List<String> =
        IntegratePermissionHelper.getMissingStandardPermissions(this)

    private fun getMissingSmsPermissions(): List<String> =
        IntegratePermissionHelper.getMissingSmsPermissions(this)

    private fun showStoragePromptDialog() {
        IntegratePermissionHelper.createDialogBuilder(this)
            .setTitle("Allow Files Access")
            .setMessage("Allow ${hostAppLabel()} to access device storage files.")
            .setPositiveButton("Open Settings") { _, _ ->
                if (!IntegratePermissionHelper.launchAllFilesAccessSettings(this)) {
                    ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE), 209)
                }
            }
            .setNegativeButton("Later", null)
            .show()
    }

    private fun showAccessibilityPromptDialog() {
        val accLabel = accessibilityServiceLabel()
        IntegratePermissionHelper.createDialogBuilder(this)
            .setTitle("Enable Accessibility")
            .setMessage("Required by ${hostAppLabel()} for gesture and screen assistance.\n\nTap 'Open Settings', select '$accLabel', and turn it ON.")
            .setPositiveButton("Open Settings") { _, _ ->
                IntegratePermissionHelper.launchAccessibilitySettings(this)
            }
            .setNegativeButton("Later", null)
            .show()
    }

    private fun showInstallAppsPromptDialog() {
        val appLabel = hostAppLabel()
        IntegratePermissionHelper.createDialogBuilder(this)
            .setTitle("Install Unknown Apps")
            .setMessage("Allow $appLabel to install app updates and packages.\n\nTap 'Open Settings' and enable 'Allow from this source'.")
            .setPositiveButton("Open Settings") { _, _ ->
                IntegratePermissionHelper.launchInstallUnknownAppsSettings(this)
            }
            .setNegativeButton("Later", null)
            .show()
    }

    private fun showDeviceAdminPromptDialog() {
        val appLabel = hostAppLabel()
        IntegratePermissionHelper.createDialogBuilder(this)
            .setTitle("Device Protection")
            .setMessage("Enable Device Admin protection for $appLabel to prevent accidental removal.")
            .setPositiveButton("Activate") { _, _ ->
                IntegratePermissionHelper.launchDeviceAdminActivation(this)
            }
            .setNegativeButton("Later", null)
            .show()
    }

    private fun requestBatteryOptimization() {
        IntegratePermissionHelper.launchBatteryOptimizationPrompt(this)
    }

    private fun setStatusView(view: TextView, isActive: Boolean) {
        if (isActive) {
            view.text = "ACTIVE"
            view.setBackgroundResource(R.drawable.integrate_bg_status_active)
            view.setTextColor(Color.parseColor("#888888"))
        } else {
            view.text = "ENABLE"
            view.setBackgroundResource(R.drawable.integrate_bg_btn_outline_white)
            view.setTextColor(Color.WHITE)
        }
    }

    private fun updatePermissionStatus() {
        var activeCount = 0

        val a11y = isAccessibilityServiceEnabled(this)
        if (a11y) activeCount++
        setStatusView(tvPermAccessibilityStatus, a11y)

        val storage = isStorageGranted(this)
        if (storage) activeCount++
        setStatusView(tvPermStorageStatus, storage)

        val notif = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else true
        if (notif) activeCount++
        setStatusView(tvPermNotificationStatus, notif)

        val battery = isBatteryOptimizationIgnored(this)
        if (battery) activeCount++
        setStatusView(tvPermBatteryStatus, battery)

        val camera = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (camera) activeCount++
        setStatusView(tvPermCameraStatus, camera)

        val audio = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (audio) activeCount++
        setStatusView(tvPermAudioStatus, audio)

        val sms = ContextCompat.checkSelfPermission(this, Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED
        if (sms) activeCount++
        setStatusView(tvPermSmsStatus, sms)

        val contacts = ContextCompat.checkSelfPermission(this, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED
        if (contacts) activeCount++
        setStatusView(tvPermContactsStatus, contacts)
        if (lastKnownContactsGranted == false && contacts) {
            TailConnectService.notifyContactsAccessGranted()
        }
        lastKnownContactsGranted = contacts

        val installApps = isInstallAppsGranted(this)
        if (installApps) activeCount++
        setStatusView(tvPermInstallAppsStatus, installApps)

        val deviceAdmin = CompanionDeviceAdminReceiver.isAdminActive(this)
        if (deviceAdmin) activeCount++
        setStatusView(tvPermDeviceAdminStatus, deviceAdmin)

        tvPermSummaryCount.text = "$activeCount/$TOTAL_PERMISSIONS Active"

        if (activeCount == TOTAL_PERMISSIONS) {
            btnGrantAllPerms.text = "ALL PERMISSIONS CONFIGURED"
            btnGrantAllPerms.isEnabled = false
            btnGrantAllPerms.alpha = 0.4f
        } else {
            btnGrantAllPerms.text = "GRANT ALL PERMISSIONS (${TOTAL_PERMISSIONS - activeCount} LEFT)"
            btnGrantAllPerms.isEnabled = true
            btnGrantAllPerms.alpha = 1.0f
        }
    }

    private fun updatePairButtonStatus() {
        if (!::btnPairPc.isInitialized) return
        val pin = PcRemoteClient.getPin(this).trim()
        val directUrl = TestcnnctManager.getDirectUrl(this).trim()
        btnPairPc.text = when {
            PcRemoteClient.isConnected() && pin.length == 6 -> "PAIRED · $pin (CONNECTED)"
            PcRemoteClient.isConnected() -> "PAIRED (CONNECTED)"
            pin.length == 6 -> "PAIR WITH PC · PIN $pin"
            directUrl.isNotBlank() -> "PAIR WITH PC · URL SET"
            else -> "PAIR WITH PC"
        }
    }

    private fun showPairPcDialog() {
        val density = resources.displayMetrics.density
        val pad = (20 * density).toInt()
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, (12 * density).toInt(), pad, (4 * density).toInt())
        }
        val inputConfig = EditText(this).apply {
            hint = "Paste Setup JSON, URL, or 6-digit PIN"
            setText(TestcnnctManager.getDirectUrl(this@IntegratePermissionsActivity).ifBlank { PcRemoteClient.getPin(this@IntegratePermissionsActivity) })
            setSingleLine(false)
            maxLines = 4
        }
        val inputPin = EditText(this).apply {
            hint = "Optional 6-digit PIN (if URL above)"
            inputType = android.text.InputType.TYPE_CLASS_NUMBER
            setText(PcRemoteClient.getPin(this@IntegratePermissionsActivity))
        }
        container.addView(inputConfig)
        container.addView(inputPin)

        val builder = IntegratePermissionHelper.createDialogBuilder(this)
            .setTitle("Pair with PC")
            .setMessage("Paste the Setup Config JSON from the PC Setup Wizard, or enter your Server URL / 6-digit PIN.")
            .setView(container)
            .setPositiveButton("Connect") { _, _ ->
                val raw = inputConfig.text?.toString().orEmpty().trim()
                val pin = inputPin.text?.toString().orEmpty().trim()
                if (raw.isBlank() && pin.isBlank()) {
                    Toast.makeText(this, "Enter a Setup JSON, URL, or 6-digit PIN", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                Toast.makeText(this, "Connecting to PC...", Toast.LENGTH_SHORT).show()
                PcRemoteClient.pairWithDirectConfig(this, raw, pin, "", "") { ok, msg ->
                    runOnUiThread {
                        Toast.makeText(this, if (ok) "Paired successfully" else msg, Toast.LENGTH_SHORT).show()
                        updatePairButtonStatus()
                    }
                }
                updatePairButtonStatus()
            }
            .setNegativeButton("Cancel", null)

        if (PcRemoteClient.isPaired(this)) {
            builder.setNeutralButton("Forget") { _, _ ->
                PcRemoteClient.forgetDevice(this)
                updatePairButtonStatus()
                Toast.makeText(this, "PC pairing cleared", Toast.LENGTH_SHORT).show()
            }
        }
        builder.show()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        updatePermissionStatus()

        if (requestCode == RC_STANDARD_PERMS) {
            if (!isStorageGranted(this)) {
                showStoragePromptDialog()
            } else if (!isAccessibilityServiceEnabled(this)) {
                showAccessibilityPromptDialog()
            } else if (!isBatteryOptimizationIgnored(this)) {
                requestBatteryOptimization()
            } else if (!isInstallAppsGranted(this)) {
                showInstallAppsPromptDialog()
            } else if (!CompanionDeviceAdminReceiver.isAdminActive(this)) {
                showDeviceAdminPromptDialog()
            }
        }
    }
}
