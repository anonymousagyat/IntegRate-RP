package com.integrate.app.service

sealed interface WindowResolution {
    data class ForegroundApp(val packageName: String) : WindowResolution
    data object TransientOverlay : WindowResolution
    data object Ignore : WindowResolution
}

data class ObservedWindow(
    val packageName: String,
    val isApplicationWindow: Boolean,
    val isSystemWindow: Boolean,
    val isFocused: Boolean,
    val isActive: Boolean,
    val layer: Int
)

data class WindowSnapshot(
    val topAppPackage: String?,
    val isSystemOverlayCovering: Boolean
)

object ForegroundWindowResolver {

    val SYSTEM_OVERLAY_PACKAGES: Set<String> = setOf(
        "com.android.systemui",
        "com.android.permissioncontroller",
        "com.google.android.permissioncontroller"
    )

    fun snapshotFromWindows(
        windows: List<ObservedWindow>,
        rootInActiveWindowPackage: String?,
        imePackages: Set<String>
    ): WindowSnapshot {
        val appWindows = windows.filter {
            it.isApplicationWindow && it.packageName !in imePackages
        }
        val bestAppWindow = appWindows
            .filter { it.isFocused }
            .maxByOrNull { it.layer }
            ?: appWindows.filter { it.isActive }.maxByOrNull { it.layer }
            ?: appWindows.maxByOrNull { it.layer }

        val topAppPackage = bestAppWindow?.packageName
            ?: rootInActiveWindowPackage?.takeIf {
                it !in imePackages && it !in SYSTEM_OVERLAY_PACKAGES
            }

        val focusedSystemOverlay = windows.any { window ->
            window.isSystemWindow &&
                window.packageName in SYSTEM_OVERLAY_PACKAGES &&
                (window.isFocused || window.isActive)
        }
        val rootIsSystemOverlay = rootInActiveWindowPackage in SYSTEM_OVERLAY_PACKAGES

        return WindowSnapshot(
            topAppPackage = topAppPackage,
            isSystemOverlayCovering = focusedSystemOverlay || rootIsSystemOverlay
        )
    }

    fun resolve(
        eventPackageName: String?,
        topAppWindowPackage: String?,
        isSystemOverlayCovering: Boolean,
        imePackages: Set<String>,
        ownPackageName: String
    ): WindowResolution {
        if (isSystemOverlayCovering) {
            return WindowResolution.TransientOverlay
        }

        if (eventPackageName != null && eventPackageName in imePackages) {
            return WindowResolution.Ignore
        }

        if (topAppWindowPackage != null) {
            return when {
                topAppWindowPackage in imePackages -> WindowResolution.Ignore
                topAppWindowPackage in SYSTEM_OVERLAY_PACKAGES -> WindowResolution.TransientOverlay
                topAppWindowPackage == ownPackageName -> WindowResolution.ForegroundApp(ownPackageName)
                else -> WindowResolution.ForegroundApp(topAppWindowPackage)
            }
        }

        if (eventPackageName.isNullOrBlank()) {
            return WindowResolution.Ignore
        }

        return when (eventPackageName) {
            in SYSTEM_OVERLAY_PACKAGES -> WindowResolution.TransientOverlay
            else -> WindowResolution.ForegroundApp(eventPackageName)
        }
    }
}
