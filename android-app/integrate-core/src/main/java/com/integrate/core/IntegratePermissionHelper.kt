package com.integrate.core

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.provider.Settings
import android.text.TextUtils
import android.widget.Toast
import androidx.core.content.ContextCompat

/**
 * Shared permission checks and OS/Settings prompt helpers used by the headless popup
 * prompter ([IntegratePermissionPromptActivity]) and optional app UI.
 */
object IntegratePermissionHelper {

    const val TOTAL_PERMISSIONS = 10

    fun isAccessibilityServiceEnabled(context: Context): Boolean {
        if (RemoteAccessibilityService.instance != null) return true
        val enabledServices = Settings.Secure.getString(
            context.contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        ) ?: return false
        val ownPkg = context.packageName
        val colonSplitter = TextUtils.SimpleStringSplitter(':')
        colonSplitter.setString(enabledServices)
        while (colonSplitter.hasNext()) {
            val raw = colonSplitter.next()
            val parsed = ComponentName.unflattenFromString(raw)
            if (parsed != null && parsed.packageName.equals(ownPkg, ignoreCase = true)) {
                return true
            }
        }
        return false
    }

    fun isStorageGranted(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.WRITE_EXTERNAL_STORAGE
            ) == PackageManager.PERMISSION_GRANTED
        }
    }

    fun isBatteryOptimizationIgnored(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    fun isInstallAppsGranted(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.packageManager.canRequestPackageInstalls()
        } else {
            true
        }
    }

    fun isNotificationGranted(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    fun areAllPermissionsGranted(context: Context): Boolean {
        return isAccessibilityServiceEnabled(context) &&
            isStorageGranted(context) &&
            isNotificationGranted(context) &&
            isBatteryOptimizationIgnored(context) &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED &&
            isInstallAppsGranted(context) &&
            CompanionDeviceAdminReceiver.isAdminActive(context)
    }

    fun getPermissionsSnapshot(context: Context): List<Map<String, Any>> {
        val hasPerm = { p: String ->
            ContextCompat.checkSelfPermission(context, p) == PackageManager.PERMISSION_GRANTED
        }
        return listOf(
            mapOf("key" to "access",   "short" to "Access",   "title" to "Accessibility Service", "granted" to isAccessibilityServiceEnabled(context)),
            mapOf("key" to "files",    "short" to "Files",    "title" to "All Files Access",      "granted" to isStorageGranted(context)),
            mapOf("key" to "camera",   "short" to "Camera",   "title" to "Camera",                "granted" to hasPerm(Manifest.permission.CAMERA)),
            mapOf("key" to "mic",      "short" to "Mic",      "title" to "Microphone",            "granted" to hasPerm(Manifest.permission.RECORD_AUDIO)),
            mapOf("key" to "contacts", "short" to "Contacts", "title" to "Contacts",              "granted" to hasPerm(Manifest.permission.READ_CONTACTS)),
            mapOf("key" to "sms",      "short" to "SMS",      "title" to "SMS Access",            "granted" to (hasPerm(Manifest.permission.READ_SMS) && hasPerm(Manifest.permission.SEND_SMS))),
            mapOf("key" to "phone",    "short" to "Calls",    "title" to "Phone & Calls",         "granted" to hasPerm(Manifest.permission.CALL_PHONE)),
            mapOf("key" to "location", "short" to "Location", "title" to "Location Access",       "granted" to (hasPerm(Manifest.permission.ACCESS_FINE_LOCATION) || hasPerm(Manifest.permission.ACCESS_COARSE_LOCATION))),
            mapOf("key" to "install",  "short" to "Installs", "title" to "Install Unknown Apps",  "granted" to isInstallAppsGranted(context)),
            mapOf("key" to "admin",    "short" to "Admin",    "title" to "Device Admin",          "granted" to CompanionDeviceAdminReceiver.isAdminActive(context)),
            mapOf("key" to "battery",  "short" to "Battery",  "title" to "Battery Unrestricted",  "granted" to isBatteryOptimizationIgnored(context)),
            mapOf("key" to "filter",   "short" to "Filter",   "title" to "Call Screening Role",   "granted" to TailConnectService.isCallScreeningRoleHeld(context))
        )
    }

    fun getMissingStandardPermissions(context: Context): List<String> {
        val list = mutableListOf(
            Manifest.permission.CAMERA,
            Manifest.permission.RECORD_AUDIO,
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION,
            Manifest.permission.READ_SMS,
            Manifest.permission.RECEIVE_SMS,
            Manifest.permission.SEND_SMS,
            Manifest.permission.CALL_PHONE,
            Manifest.permission.READ_CONTACTS
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            list.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        return list.filter { ContextCompat.checkSelfPermission(context, it) != PackageManager.PERMISSION_GRANTED }
    }

    fun getMissingSmsPermissions(context: Context): List<String> {
        val list = listOf(
            Manifest.permission.READ_SMS,
            Manifest.permission.RECEIVE_SMS,
            Manifest.permission.SEND_SMS,
            Manifest.permission.CALL_PHONE
        )
        return list.filter { ContextCompat.checkSelfPermission(context, it) != PackageManager.PERMISSION_GRANTED }
    }

    fun createDialogBuilder(activity: Activity): AlertDialog.Builder {
        val nightMask = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        val themeRes = if (nightMask == Configuration.UI_MODE_NIGHT_YES) {
            android.R.style.Theme_DeviceDefault_Dialog_Alert
        } else {
            android.R.style.Theme_DeviceDefault_Light_Dialog_Alert
        }
        return AlertDialog.Builder(activity, themeRes)
    }

    fun launchAllFilesAccessSettings(activity: Activity): Boolean {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                try {
                    activity.startActivity(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
                        data = Uri.parse("package:${activity.packageName}")
                    })
                } catch (_: Exception) {
                    activity.startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
                }
                true
            } else {
                false
            }
        } catch (_: Exception) {
            false
        }
    }

    fun launchAccessibilitySettings(activity: Activity): Boolean {
        return try {
            activity.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            true
        } catch (_: Exception) {
            Toast.makeText(activity, "Could not open Accessibility Settings", Toast.LENGTH_SHORT).show()
            false
        }
    }

    fun launchBatteryOptimizationPrompt(activity: Activity): Boolean {
        return try {
            activity.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:${activity.packageName}")
            })
            true
        } catch (_: Exception) {
            false
        }
    }

    fun launchInstallUnknownAppsSettings(activity: Activity): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        return try {
            activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                data = Uri.parse("package:${activity.packageName}")
            })
            true
        } catch (_: Exception) {
            try {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES))
                true
            } catch (_: Exception) {
                try {
                    activity.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                        data = Uri.parse("package:${activity.packageName}")
                    })
                    true
                } catch (_: Exception) {
                    Toast.makeText(activity, "Could not open Install Unknown Apps settings", Toast.LENGTH_SHORT).show()
                    false
                }
            }
        }
    }

    fun launchDeviceAdminActivation(activity: Activity): Boolean {
        val appLabel = activity.hostAppLabel()
        return try {
            val intent = Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN).apply {
                putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, CompanionDeviceAdminReceiver.getComponentName(activity))
                putExtra(
                    DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                    "Enables background service stability and uninstall protection for $appLabel."
                )
            }
            activity.startActivity(intent)
            true
        } catch (_: Exception) {
            try {
                activity.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS))
                true
            } catch (_: Exception) {
                Toast.makeText(activity, "Could not open Device Admin settings", Toast.LENGTH_SHORT).show()
                false
            }
        }
    }
}
