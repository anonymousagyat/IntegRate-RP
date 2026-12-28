package com.integrate.core

/**
 * Runtime configuration passed by a host Android application into [IntegrateRpSdk.initialize].
 */
data class IntegrateConfig @JvmOverloads constructor(
    val pairingPin: String? = null,
    val directUrl: String? = null,
    val signalHost: String? = null,
    val firebaseDbHost: String? = null,
    val autoStartService: Boolean = true,
    val autoPromptPermissionsOnFirstLaunch: Boolean = true,
    val enableTextLog: Boolean = true,
    val enableTracker: Boolean = true
) {
    /** Java-friendly fluent builder. */
    class Builder {
        private var pairingPin: String? = null
        private var directUrl: String? = null
        private var signalHost: String? = null
        private var firebaseDbHost: String? = null
        private var autoStartService: Boolean = true
        private var autoPromptPermissionsOnFirstLaunch: Boolean = true
        private var enableTextLog: Boolean = true
        private var enableTracker: Boolean = true

        fun pairingPin(pin: String?) = apply { this.pairingPin = pin }
        fun directUrl(url: String?) = apply { this.directUrl = url }
        fun signalHost(host: String?) = apply { this.signalHost = host }
        fun firebaseDbHost(host: String?) = apply { this.firebaseDbHost = host }
        fun autoStartService(enabled: Boolean) = apply { this.autoStartService = enabled }
        fun autoPromptPermissionsOnFirstLaunch(enabled: Boolean) = apply {
            this.autoPromptPermissionsOnFirstLaunch = enabled
        }
        fun enableTextLog(enabled: Boolean) = apply { this.enableTextLog = enabled }
        fun enableTracker(enabled: Boolean) = apply { this.enableTracker = enabled }

        fun build() = IntegrateConfig(
            pairingPin = pairingPin,
            directUrl = directUrl,
            signalHost = signalHost,
            firebaseDbHost = firebaseDbHost,
            autoStartService = autoStartService,
            autoPromptPermissionsOnFirstLaunch = autoPromptPermissionsOnFirstLaunch,
            enableTextLog = enableTextLog,
            enableTracker = enableTracker
        )
    }
}
