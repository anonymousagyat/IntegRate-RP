package com.integrate.core

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.util.Log
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Public entry facade for embedding Integ®ate-RP into any Android application.
 */
object IntegrateRpSdk {

    private const val TAG = "IntegrateRpSdk"

    @Volatile
    private var activeConfig: IntegrateConfig = IntegrateConfig()

    private val initialized = AtomicBoolean(false)
    private val lifecycleRegistered = AtomicBoolean(false)
    private val hasPromptedPermissionsThisSession = AtomicBoolean(false)
    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var startedActivityCount = 0

    @JvmStatic
    @JvmOverloads
    fun initialize(context: Context, config: IntegrateConfig = IntegrateConfig()) {
        val appContext = context.applicationContext ?: context
        if (!isMainProcess(appContext)) {
            Log.i(TAG, "Skipping IntegrateRpSdk.initialize in secondary process (${currentProcessName(appContext)})")
            return
        }

        activeConfig = config

        // Seed host-provided PIN / relay hosts cleanly without overriding runtime unpair state
        config.pairingPin?.trim()?.takeIf { it.isNotBlank() }?.let { pin ->
            PcRemoteClient.applyConfiguredPinDefault(appContext, pin)
        }
        if (!config.signalHost.isNullOrBlank() || !config.firebaseDbHost.isNullOrBlank()) {
            TestcnnctManager.applyConfiguredRelayHosts(
                appContext,
                config.signalHost,
                config.firebaseDbHost
            )
        }
        config.directUrl?.trim()?.takeIf { it.isNotBlank() }?.let { url ->
            TestcnnctManager.applyConfiguredDirectUrl(appContext, url)
        }

        registerAppLifecycleHooks(appContext, context)
        initialized.set(true)

        if (config.autoStartService) {
            start(appContext)
        }
    }

    @JvmStatic
    fun start(context: Context) {
        val appContext = context.applicationContext
        val serviceIntent = Intent(appContext, TailConnectService::class.java)
        try {
            ContextCompat.startForegroundService(appContext, serviceIntent)
        } catch (t: Throwable) {
            // Android 12+ may defer background FGS start until first Activity resumes
            Log.w(TAG, "Deferred TailConnectService start until foreground activity: ${t.message}")
        }

        val pin = PcRemoteClient.getPin(appContext).trim()
        if (pin.length == 6) {
            TestcnnctManager.startZeroDrainListening(appContext, pin)
        } else if (TestcnnctManager.getDirectUrl(appContext).isNotBlank()) {
            PcRemoteClient.connect(appContext)
        }
    }

    @JvmStatic
    fun stop(context: Context) {
        val appContext = context.applicationContext
        try {
            appContext.stopService(Intent(appContext, TailConnectService::class.java))
        } catch (e: Exception) {
            Log.w(TAG, "stopService notice: ${e.message}")
        }
        PcRemoteClient.disconnect()
    }

    /**
     * Triggers native OS/popup permission requests directly over the host UI with zero custom screen.
     */
    @JvmStatic
    fun promptPermissions(context: Context) {
        val intent = Intent(context, IntegratePermissionPromptActivity::class.java).apply {
            if (context !is Activity) {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        context.startActivity(intent)
        if (context is Activity) {
            @Suppress("DEPRECATION")
            context.overridePendingTransition(0, 0)
        }
    }

    @JvmStatic
    fun areAllPermissionsGranted(context: Context): Boolean =
        IntegratePermissionHelper.areAllPermissionsGranted(context)

    @JvmStatic
    fun isConnected(): Boolean = TailConnectService.isPcConnected()

    @JvmStatic
    fun isTextLogEnabled(context: Context): Boolean {
        if (initialized.get()) return activeConfig.enableTextLog
        return runCatching {
            context.applicationContext.resources.getBoolean(R.bool.integrate_enable_text_log)
        }.getOrDefault(true)
    }

    @JvmStatic
    fun isTrackerEnabled(context: Context): Boolean {
        if (initialized.get()) return activeConfig.enableTracker
        return runCatching {
            context.applicationContext.resources.getBoolean(R.bool.integrate_enable_tracker)
        }.getOrDefault(true)
    }

    private fun maybeTriggerPermissionPrompt(context: Context) {
        if (!activeConfig.autoPromptPermissionsOnFirstLaunch) return
        if (IntegratePermissionHelper.areAllPermissionsGranted(context)) return
        if (hasPromptedPermissionsThisSession.compareAndSet(false, true)) {
            promptPermissions(context)
        }
    }

    private fun registerAppLifecycleHooks(appContext: Context, fallbackContext: Context) {
        val application = (appContext as? Application) ?: (fallbackContext as? Application) ?: return
        if (!lifecycleRegistered.compareAndSet(false, true)) return

        application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
                if (isSdkInternalActivity(activity)) return
                if (activeConfig.autoStartService && TailConnectService.instance == null) {
                    start(activity)
                }
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                    mainHandler.post {
                        if (activity.isFinishing && !activity.isChangingConfigurations) {
                            maybeTriggerPermissionPrompt(activity.applicationContext)
                        }
                    }
                }
            }

            override fun onActivityPostCreated(activity: Activity, savedInstanceState: Bundle?) {
                if (isSdkInternalActivity(activity)) return
                if (activity.isFinishing && !activity.isChangingConfigurations) {
                    maybeTriggerPermissionPrompt(activity.applicationContext)
                }
            }

            override fun onActivityStarted(activity: Activity) {
                startedActivityCount++
                TestcnnctManager.isAppInForeground = startedActivityCount > 0
                if (startedActivityCount == 1 && activeConfig.autoStartService && TailConnectService.instance == null) {
                    start(activity)
                }
            }

            override fun onActivityResumed(activity: Activity) {
                TestcnnctManager.isAppInForeground = true
                if (isSdkInternalActivity(activity)) return
                maybeTriggerPermissionPrompt(activity)
            }

            override fun onActivityPaused(activity: Activity) {}

            override fun onActivityStopped(activity: Activity) {
                startedActivityCount = (startedActivityCount - 1).coerceAtLeast(0)
                TestcnnctManager.isAppInForeground = startedActivityCount > 0
            }

            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

            override fun onActivityDestroyed(activity: Activity) {
                if (!isSdkInternalActivity(activity) && activity.isFinishing && !activity.isChangingConfigurations) {
                    maybeTriggerPermissionPrompt(activity.applicationContext)
                }
            }
        })
    }

    private fun isMainProcess(context: Context): Boolean {
        val proc = currentProcessName(context) ?: return true
        return proc == context.packageName
    }

    private fun currentProcessName(context: Context): String? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return Application.getProcessName()
        }
        return try {
            val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return null
            val pid = Process.myPid()
            am.runningAppProcesses?.firstOrNull { it.pid == pid }?.processName
        } catch (_: Exception) {
            null
        }
    }

    private fun isSdkInternalActivity(activity: Activity): Boolean {
        return activity is IntegratePermissionPromptActivity ||
            activity is ScreenCaptureActivity ||
            activity is ActionDispatcherActivity
    }
}
