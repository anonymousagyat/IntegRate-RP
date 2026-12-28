package com.integrate.core

import android.content.ComponentName
import android.content.Context
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

object AppAliasManager {
    private const val TAG = "AppAliasManager"
    private const val META_ALIAS_KEY = "integrate_alias_key"
    private const val PREFS_NAME = "integrate_alias_prefs"
    private const val KEY_ACTIVE_ALIAS = "active_alias"
    private val switchMutex = Mutex()

    data class AliasEntry(
        val key: String,
        val label: String,
        val component: ComponentName,
        val enabled: Boolean
    )

    @Suppress("DEPRECATION")
    private fun discoverAliases(context: Context): List<AliasEntry> {
        val pm = context.packageManager
        val flags = PackageManager.GET_ACTIVITIES or
            PackageManager.MATCH_DISABLED_COMPONENTS or
            PackageManager.GET_META_DATA

        val pkgInfo = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(flags.toLong()))
            } else {
                pm.getPackageInfo(context.packageName, flags)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed inspecting package aliases: ${e.message}")
            return emptyList()
        }

        val activities: Array<ActivityInfo> = pkgInfo.activities ?: return emptyList()
        val entries = mutableListOf<AliasEntry>()
        for (info in activities) {
            val aliasKey = info.metaData?.getString(META_ALIAS_KEY)?.trim()?.lowercase().orEmpty()
            if (aliasKey.isEmpty()) continue
            val comp = ComponentName(context.packageName, info.name)
            val isEnabled = when (pm.getComponentEnabledSetting(comp)) {
                PackageManager.COMPONENT_ENABLED_STATE_ENABLED -> true
                PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                PackageManager.COMPONENT_ENABLED_STATE_DISABLED_USER,
                PackageManager.COMPONENT_ENABLED_STATE_DISABLED_UNTIL_USED -> false
                else -> info.enabled
            }
            val label = try {
                info.loadLabel(pm).toString().trim().ifEmpty { aliasKey }
            } catch (_: Exception) {
                aliasKey
            }
            entries.add(AliasEntry(aliasKey, label, comp, isEnabled))
        }
        return entries
    }

    fun getActiveKey(context: Context): String {
        val aliases = discoverAliases(context)
        if (aliases.isEmpty()) return "app_default"
        val enabled = aliases.firstOrNull { it.enabled }
        return enabled?.key ?: "hidden"
    }

    fun getStatusMap(context: Context): Map<String, Any> {
        val aliases = discoverAliases(context)
        if (aliases.isEmpty()) {
            return mapOf(
                "supported" to false,
                "activeAlias" to "app_default",
                "availableAliases" to emptyList<String>(),
                "timestamp" to System.currentTimeMillis()
            )
        }
        val active = aliases.firstOrNull { it.enabled }?.key ?: "hidden"
        val keys = aliases.map { it.key } + "hidden"
        return mapOf(
            "supported" to true,
            "activeAlias" to active,
            "availableAliases" to keys,
            "timestamp" to System.currentTimeMillis()
        )
    }

    private fun applyComponentStates(pm: PackageManager, changes: List<Pair<AliasEntry, Boolean>>) {
        if (changes.isEmpty()) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val settings = changes.map { (entry, wantEnabled) ->
                PackageManager.ComponentEnabledSetting(
                    entry.component,
                    if (wantEnabled) PackageManager.COMPONENT_ENABLED_STATE_ENABLED
                    else PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                    PackageManager.DONT_KILL_APP
                )
            }
            pm.setComponentEnabledSettings(settings)
        } else {
            changes.filter { it.second }.forEach { (entry, _) ->
                pm.setComponentEnabledSetting(
                    entry.component,
                    PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                    PackageManager.DONT_KILL_APP
                )
            }
            changes.filter { !it.second }.forEach { (entry, _) ->
                pm.setComponentEnabledSetting(
                    entry.component,
                    PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                    PackageManager.DONT_KILL_APP
                )
            }
        }
    }

    suspend fun switchAliasUniversal(
        context: Context,
        requestedKey: String,
        evictDelayMs: Long = 500L
    ): Map<String, Any> = switchMutex.withLock {
        val key = requestedKey.trim().lowercase()
        val aliases = withContext(Dispatchers.IO) { discoverAliases(context) }
        if (aliases.isEmpty()) {
            return@withLock mapOf(
                "success" to false,
                "supported" to false,
                "activeAlias" to "app_default",
                "availableAliases" to emptyList<String>(),
                "error" to "App icon switching is not declared in this build"
            )
        }

        val target = if (key == "hidden") {
            null
        } else {
            aliases.firstOrNull { it.key == key }
                ?: if (key == "app_default") aliases.firstOrNull { it.key == "rp" } else null
        }

        if (key != "hidden" && target == null) {
            return@withLock mapOf(
                "success" to false,
                "supported" to true,
                "activeAlias" to (aliases.firstOrNull { it.enabled }?.key ?: "hidden"),
                "availableAliases" to (aliases.map { it.key } + "hidden"),
                "error" to "Unknown icon preset: $requestedKey"
            )
        }

        val pm = context.packageManager
        try {
            val currentlyEnabled = aliases.filter { it.enabled }
            val switchingVisiblePresets = target != null &&
                currentlyEnabled.isNotEmpty() &&
                currentlyEnabled.any { it.component != target.component }

            if (switchingVisiblePresets && evictDelayMs > 0L) {
                // Phase 1: Evict active launcher slot (1 -> 0) so all OEM launchers purge stale IconCache
                withContext(Dispatchers.IO) {
                    applyComponentStates(pm, currentlyEnabled.map { it to false })
                }
                delay(evictDelayMs)
                // Phase 2: Re-enable only the target alias (0 -> 1) so icon and label reload together
                withContext(Dispatchers.IO) {
                    applyComponentStates(pm, listOf(target!! to true))
                }
                Log.i(TAG, "Universal two-phase alias switch '$key' complete after ${evictDelayMs}ms evict pause")
            } else {
                val delta = aliases.mapNotNull { entry ->
                    val wantEnabled = target != null && entry.component == target.component
                    if (entry.enabled == wantEnabled) null else entry to wantEnabled
                }
                withContext(Dispatchers.IO) {
                    applyComponentStates(pm, delta)
                }
                Log.i(TAG, "Single-phase alias switch '$key' (${delta.size} component diff)")
            }

            withContext(Dispatchers.IO) {
                context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_ACTIVE_ALIAS, target?.key ?: "hidden")
                    .apply()
            }

            val latest = withContext(Dispatchers.IO) { getStatusMap(context).toMutableMap() }
            latest["success"] = true
            return@withLock latest
        } catch (e: Exception) {
            Log.e(TAG, "Failed switching launcher alias to '$key': ${e.message}")
            val fallback = withContext(Dispatchers.IO) { getStatusMap(context).toMutableMap() }
            fallback["success"] = false
            fallback["error"] = e.message ?: "PackageManager alias switch failed"
            return@withLock fallback
        }
    }
}
