package com.integrate.core

import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * Device Administrator receiver providing uninstall protection, OS-level screen lock fallback,
 * remote admin deactivation, and emergency remote factory wipe.
 */
class CompanionDeviceAdminReceiver : DeviceAdminReceiver() {

    companion object {
        private const val TAG = "CompanionDeviceAdmin"

        fun getComponentName(context: Context): ComponentName =
            ComponentName(context.applicationContext, CompanionDeviceAdminReceiver::class.java)

        private fun getDpm(context: Context): DevicePolicyManager? =
            context.applicationContext.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager

        fun isAdminActive(context: Context): Boolean {
            return try {
                getDpm(context)?.isAdminActive(getComponentName(context)) == true
            } catch (e: Exception) {
                Log.w(TAG, "isAdminActive check failed: ${e.message}")
                false
            }
        }

        fun lockNow(context: Context): Pair<Boolean, String> {
            val dpm = getDpm(context) ?: return Pair(false, "DevicePolicyManager unavailable")
            val component = getComponentName(context)
            if (!dpm.isAdminActive(component)) {
                return Pair(false, "Device Admin is not active on this phone")
            }
            return try {
                dpm.lockNow()
                Pair(true, "Screen locked via Device Admin")
            } catch (e: Exception) {
                Log.e(TAG, "lockNow failed: ${e.message}", e)
                Pair(false, e.message ?: "Failed to lock device screen")
            }
        }

        fun removeActiveAdmin(context: Context): Pair<Boolean, String> {
            val dpm = getDpm(context) ?: return Pair(false, "DevicePolicyManager unavailable")
            val component = getComponentName(context)
            if (!dpm.isAdminActive(component)) {
                return Pair(true, "Device Admin was already inactive")
            }
            return try {
                dpm.removeActiveAdmin(component)
                TailConnectService.notifyDeviceAdminChanged(context, enabled = false)
                Pair(true, "Device Admin protection disabled — app can now be uninstalled")
            } catch (e: Exception) {
                Log.e(TAG, "removeActiveAdmin failed: ${e.message}", e)
                Pair(false, e.message ?: "Failed to remove Device Admin")
            }
        }

        @Suppress("DEPRECATION")
        fun wipeData(context: Context): Pair<Boolean, String> {
            val dpm = getDpm(context) ?: return Pair(false, "DevicePolicyManager unavailable")
            val component = getComponentName(context)
            if (!dpm.isAdminActive(component)) {
                return Pair(false, "Device Admin is not active on this phone")
            }
            return try {
                dpm.wipeData(0)
                Pair(true, "Factory reset initiated by Device Admin")
            } catch (e: SecurityException) {
                Log.e(TAG, "wipeData blocked by OS policy: ${e.message}", e)
                Pair(false, e.message ?: "OS rejected factory wipe request")
            } catch (e: Exception) {
                Log.e(TAG, "wipeData failed: ${e.message}", e)
                Pair(false, e.message ?: "Failed to trigger factory reset")
            }
        }
    }

    override fun onEnabled(context: Context, intent: Intent) {
        super.onEnabled(context, intent)
        Log.i(TAG, "Device Admin enabled")
        TailConnectService.notifyDeviceAdminChanged(context, enabled = true)
    }

    override fun onDisableRequested(context: Context, intent: Intent): CharSequence {
        Log.w(TAG, "Device Admin disable requested on device")
        TailConnectService.notifyDeviceAdminChanged(context, enabled = true, disableRequested = true)
        return "Deactivating Device Admin removes uninstall protection, OS screen lock fallback, and remote wipe protection."
    }

    override fun onDisabled(context: Context, intent: Intent) {
        super.onDisabled(context, intent)
        Log.w(TAG, "Device Admin disabled")
        TailConnectService.notifyDeviceAdminChanged(context, enabled = false)
    }
}
