package com.integrate.core

import android.content.ComponentName
import android.content.Context

/** Returns the host application's display name dynamically across any embedding app. */
fun Context.hostAppLabel(): String {
    return try {
        applicationInfo.loadLabel(packageManager).toString().takeIf { it.isNotBlank() } ?: "App"
    } catch (_: Exception) {
        "App"
    }
}

/** Returns the merged Android Settings label for RemoteAccessibilityService, falling back to host app name. */
fun Context.accessibilityServiceLabel(): String {
    return try {
        val info = packageManager.getServiceInfo(ComponentName(this, RemoteAccessibilityService::class.java), 0)
        info.loadLabel(packageManager).toString().takeIf { it.isNotBlank() } ?: hostAppLabel()
    } catch (_: Exception) {
        hostAppLabel()
    }
}
