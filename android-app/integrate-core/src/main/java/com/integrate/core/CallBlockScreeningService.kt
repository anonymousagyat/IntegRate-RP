package com.integrate.core

import android.os.Build
import android.telecom.Call
import android.telecom.CallScreeningService
import android.util.Log

/**
 * Intercepts incoming voice calls natively on Android 10+ when Integ®ate-RP
 * holds ROLE_CALL_SCREENING, silently disallowing & rejecting blocked numbers
 * without disturbing outgoing calls dialed from the phone.
 */
class CallBlockScreeningService : CallScreeningService() {

    companion object {
        private const val TAG = "CallBlockScreening"
    }

    override fun onScreenCall(callDetails: Call.Details) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
            callDetails.callDirection == Call.Details.DIRECTION_OUTGOING
        ) {
            respondAllow(callDetails)
            return
        }

        val callerNumber = callDetails.handle?.schemeSpecificPart?.trim() ?: ""
        val matched = if (callerNumber.isNotBlank()) {
            BlockedNumberStoreManager.matchBlockedEntry(applicationContext, callerNumber)
        } else {
            null
        }

        if (matched != null) {
            Log.i(TAG, "Blocking incoming call from $callerNumber (rule=${matched.number})")
            val rejectResponse = CallResponse.Builder()
                .setDisallowCall(true)
                .setRejectCall(true)
                .setSkipCallLog(false)
                .setSkipNotification(true)
                .build()
            respondToCall(callDetails, rejectResponse)

            val updatedEntry = BlockedNumberStoreManager.recordBlockedAttempt(applicationContext, callerNumber) ?: matched
            TailConnectService.notifyBlockedCallIntercepted(applicationContext, updatedEntry, callerNumber)
        } else {
            respondAllow(callDetails)
        }
    }

    private fun respondAllow(callDetails: Call.Details) {
        val allowResponse = CallResponse.Builder()
            .setDisallowCall(false)
            .setRejectCall(false)
            .setSkipCallLog(false)
            .setSkipNotification(false)
            .build()
        respondToCall(callDetails, allowResponse)
    }
}
