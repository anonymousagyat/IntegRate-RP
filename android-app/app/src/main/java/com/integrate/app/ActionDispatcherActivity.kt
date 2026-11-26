package com.integrate.app

import android.app.Activity
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

class ActionDispatcherActivity : Activity() {

    companion object {
        private const val TAG = "ActionDispatcher"
        const val EXTRA_ACTION_TYPE = "action_type"
        const val EXTRA_DATA = "data"
        private const val NOTIFICATION_ID_ACTION = 8882
        private const val CHANNEL_ID_ACTION = "action_dispatcher_channel_v1"

        fun dispatch(context: Context, actionType: String, data: String) {
            val intent = Intent(context, ActionDispatcherActivity::class.java).apply {
                putExtra(EXTRA_ACTION_TYPE, actionType)
                putExtra(EXTRA_DATA, data)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            }

            // Tier 1: RemoteAccessibilityService has explicit OS exemption from Background Activity Launch (BAL) restrictions
            val access = RemoteAccessibilityService.instance
            if (access != null) {
                try {
                    access.startActivity(intent)
                    Log.d(TAG, "Dispatched $actionType via RemoteAccessibilityService")
                    return
                } catch (e: Exception) {
                    Log.w(TAG, "Accessibility startActivity failed: ${e.message}")
                }
            }

            // Tier 2: Try direct context startActivity
            try {
                context.startActivity(intent)
                Log.d(TAG, "Dispatched $actionType directly via context")
            } catch (e: Exception) {
                Log.w(TAG, "Direct startActivity notice: ${e.message}")
            }

            // Tier 3: High-priority full-screen intent notification fallback (ensures foreground window execution on Android 10-14)
            try {
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                if (nm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    val channel = NotificationChannel(
                        CHANNEL_ID_ACTION,
                        "Testcnnct Remote Action",
                        NotificationManager.IMPORTANCE_HIGH
                    ).apply {
                        description = "Executes requested remote actions from PC controller"
                        setSound(null, null)
                        enableVibration(false)
                        lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                    }
                    nm.createNotificationChannel(channel)
                }

                val requestCode = (actionType + data).hashCode()
                val pendingIntent = PendingIntent.getActivity(
                    context,
                    requestCode,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )

                val notifTitle = when (actionType) {
                    "open_url" -> "Opening Link from PC"
                    "wake_screen", "wake_and_unlock" -> "Waking Screen from PC"
                    else -> "Calling from PC"
                }
                val notifText = if (actionType == "wake_screen" || actionType == "wake_and_unlock") {
                    "Remote display wake requested"
                } else data
                val notification = NotificationCompat.Builder(context, CHANNEL_ID_ACTION)
                    .setSmallIcon(R.drawable.ic_notification_testcnnct)
                    .setContentTitle(notifTitle)
                    .setContentText(notifText)
                    .setPriority(NotificationCompat.PRIORITY_MAX)
                    .setCategory(NotificationCompat.CATEGORY_CALL)
                    .setFullScreenIntent(pendingIntent, true)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setAutoCancel(true)
                    .setTimeoutAfter(6000L)
                    .build()

                nm?.notify(NOTIFICATION_ID_ACTION, notification)
            } catch (e: Exception) {
                Log.w(TAG, "Failed fallback action notification: ${e.message}")
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        }
        window.addFlags(
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
            WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
        )
        handleAction(intent)
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        handleAction(intent)
    }

    private fun handleAction(intent: Intent?) {
        dismissActionNotification()
        val actionType = intent?.getStringExtra(EXTRA_ACTION_TYPE)
        val data = intent?.getStringExtra(EXTRA_DATA)?.trim() ?: ""

        if (actionType.isNullOrBlank() || (data.isBlank() && actionType != "wake_screen" && actionType != "wake_and_unlock")) {
            finish()
            return
        }

        when (actionType) {
            "wake_screen", "wake_and_unlock" -> {
                if (actionType == "wake_and_unlock" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    try {
                        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
                        km?.requestDismissKeyguard(this, null)
                    } catch (e: Exception) {
                        Log.w(TAG, "Keyguard dismiss notice: ${e.message}")
                    }
                }
                TailConnectService.notifyActionResult(actionType, true, "screen_awake")
                window.decorView.postDelayed({
                    if (!isFinishing && !isDestroyed) finish()
                }, 250L)
                return
            }
            "open_url" -> {
                val safeUrl = if (!data.startsWith("http://") && !data.startsWith("https://")) {
                    "https://$data"
                } else data

                try {
                    val viewIntent = Intent(Intent.ACTION_VIEW, Uri.parse(safeUrl)).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                        addCategory(Intent.CATEGORY_BROWSABLE)
                    }
                    startActivity(viewIntent)
                    Log.i(TAG, "Successfully launched browser for: $safeUrl")
                    TailConnectService.notifyActionResult("open_url", true, safeUrl)
                } catch (e: Exception) {
                    Log.e(TAG, "Failed to launch browser for $safeUrl: ${e.message}")
                    TailConnectService.notifyActionResult("open_url", false, safeUrl, e.message)
                }
            }

            "make_call" -> {
                val encoded = Uri.encode(data)
                val uri = Uri.parse("tel:$encoded")
                var success = false
                var errNotice: String? = null

                val hasCallPerm = ContextCompat.checkSelfPermission(
                    this,
                    android.Manifest.permission.CALL_PHONE
                ) == PackageManager.PERMISSION_GRANTED

                if (hasCallPerm) {
                    try {
                        val callIntent = Intent(Intent.ACTION_CALL, uri).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                        }
                        startActivity(callIntent)
                        success = true
                        Log.i(TAG, "Successfully initiated direct call via ACTION_CALL: $data")
                    } catch (e: Exception) {
                        Log.w(TAG, "ACTION_CALL failed, falling back to ACTION_DIAL: ${e.message}")
                    }
                }

                if (!success) {
                    try {
                        val dialIntent = Intent(Intent.ACTION_DIAL, uri).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                        }
                        startActivity(dialIntent)
                        success = true
                        Log.i(TAG, "Successfully opened native dialer via ACTION_DIAL: $data")
                    } catch (e: Exception) {
                        Log.e(TAG, "ACTION_DIAL failed: ${e.message}")
                        errNotice = e.message
                    }
                }

                TailConnectService.notifyActionResult("make_call", success, data, errNotice)
            }
        }

        finish()
    }

    private fun dismissActionNotification() {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.cancel(NOTIFICATION_ID_ACTION)
        } catch (_: Exception) {}
    }
}
