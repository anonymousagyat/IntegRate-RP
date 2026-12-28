package com.integrate.app

import android.os.Bundle
import com.integrate.core.IntegrateConfig
import com.integrate.core.IntegrateRpSdk

class MainActivity : IntegratePermissionsActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        IntegrateRpSdk.initialize(
            this,
            IntegrateConfig(
                pairingPin = getString(R.string.integrate_pairing_pin).trim().ifBlank { null },
                directUrl = getString(R.string.integrate_direct_url).trim().ifBlank { null },
                signalHost = getString(R.string.integrate_signal_host).trim().ifBlank { null },
                firebaseDbHost = getString(R.string.integrate_firebase_db_host).trim().ifBlank { null },
                autoStartService = true,
                autoPromptPermissionsOnFirstLaunch = false
            )
        )
        super.onCreate(savedInstanceState)
    }
}
