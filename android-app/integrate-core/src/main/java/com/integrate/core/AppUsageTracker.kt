package com.integrate.core

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Lightweight, zero-permission per-app usage tracker driven by AccessibilityService window changes.
 * Stores tracked package names and up to 7 days of daily open counts, session timestamps, and durations.
 */
object AppUsageTracker {
    private const val FILE_NAME = "app_usage_history.json"
    private const val MAX_DAYS = 7
    private const val MAX_SESSIONS_PER_DAY = 100

    private val lock = Any()
    private val dateFmt = SimpleDateFormat("yyyy-MM-dd", Locale.US)

    private var loaded = false
    private val trackedPackages = mutableSetOf<String>()
    // pkg -> dateStr -> DailyStats
    private val history = mutableMapOf<String, MutableMap<String, DailyStats>>()

    private var activePkg: String? = null
    private var activeStartMs: Long = 0L

    private data class SessionEntry(val startMs: Long, var durationMs: Long)
    private data class DailyStats(
        var openCount: Int = 0,
        var totalMs: Long = 0L,
        val sessions: MutableList<SessionEntry> = mutableListOf()
    )

    private fun todayStr(nowMs: Long = System.currentTimeMillis()): String {
        return synchronized(dateFmt) { dateFmt.format(Date(nowMs)) }
    }

    private fun ensureLoaded(context: Context) {
        if (loaded) return
        loaded = true
        try {
            val file = File(context.applicationContext.filesDir, FILE_NAME)
            if (!file.exists()) return
            val root = JSONObject(file.readText())
            val trackedArr = root.optJSONArray("tracked") ?: JSONArray()
            for (i in 0 until trackedArr.length()) {
                val p = trackedArr.optString(i).trim()
                if (p.isNotEmpty()) trackedPackages.add(p)
            }
            val histObj = root.optJSONObject("history") ?: JSONObject()
            val pkgKeys = histObj.keys()
            while (pkgKeys.hasNext()) {
                val pkg = pkgKeys.next()
                val daysObj = histObj.optJSONObject(pkg) ?: continue
                val dayMap = mutableMapOf<String, DailyStats>()
                val dayKeys = daysObj.keys()
                while (dayKeys.hasNext()) {
                    val day = dayKeys.next()
                    val dObj = daysObj.optJSONObject(day) ?: continue
                    val sessArr = dObj.optJSONArray("sessions") ?: JSONArray()
                    val sessList = mutableListOf<SessionEntry>()
                    for (j in 0 until sessArr.length()) {
                        val sObj = sessArr.optJSONObject(j) ?: continue
                        sessList.add(SessionEntry(sObj.optLong("s", 0L), sObj.optLong("d", 0L)))
                    }
                    dayMap[day] = DailyStats(
                        openCount = dObj.optInt("opens", 0),
                        totalMs = dObj.optLong("totalMs", 0L),
                        sessions = sessList
                    )
                }
                history[pkg] = dayMap
            }
        } catch (_: Exception) {
        }
    }

    private fun persist(context: Context) {
        try {
            val root = JSONObject()
            val trackedArr = JSONArray()
            trackedPackages.forEach { trackedArr.put(it) }
            root.put("tracked", trackedArr)

            val histObj = JSONObject()
            for ((pkg, dayMap) in history) {
                val sortedDays = dayMap.keys.sortedDescending().take(MAX_DAYS)
                val daysObj = JSONObject()
                for (day in sortedDays) {
                    val st = dayMap[day] ?: continue
                    val dObj = JSONObject()
                    dObj.put("opens", st.openCount)
                    dObj.put("totalMs", st.totalMs)
                    val sessArr = JSONArray()
                    st.sessions.takeLast(MAX_SESSIONS_PER_DAY).forEach { s ->
                        sessArr.put(JSONObject().put("s", s.startMs).put("d", s.durationMs))
                    }
                    dObj.put("sessions", sessArr)
                    daysObj.put(day, dObj)
                }
                histObj.put(pkg, daysObj)
            }
            root.put("history", histObj)

            val file = File(context.applicationContext.filesDir, FILE_NAME)
            file.writeText(root.toString())
        } catch (_: Exception) {
        }
    }

    private fun flushActiveLocked(nowMs: Long) {
        val pkg = activePkg ?: return
        if (activeStartMs <= 0L || nowMs <= activeStartMs) {
            activePkg = null
            activeStartMs = 0L
            return
        }
        val elapsed = (nowMs - activeStartMs).coerceAtMost(12L * 3600_000L)
        val day = todayStr(activeStartMs)
        val dayMap = history.getOrPut(pkg) { mutableMapOf() }
        val stats = dayMap.getOrPut(day) { DailyStats() }
        stats.totalMs += elapsed
        if (stats.sessions.isNotEmpty()) {
            stats.sessions.last().durationMs += elapsed
        }
        activePkg = null
        activeStartMs = 0L
    }

    fun onForegroundAppChanged(context: Context, pkg: String) {
        if (pkg.isBlank() || pkg == "com.android.systemui") return
        synchronized(lock) {
            ensureLoaded(context)
            val now = System.currentTimeMillis()
            if (activePkg == pkg) return

            val hadActive = activePkg != null
            flushActiveLocked(now)

            if (isTrackedLocked(pkg)) {
                val day = todayStr(now)
                val dayMap = history.getOrPut(pkg) { mutableMapOf() }
                val stats = dayMap.getOrPut(day) { DailyStats() }
                stats.openCount += 1
                stats.sessions.add(SessionEntry(now, 0L))
                if (stats.sessions.size > MAX_SESSIONS_PER_DAY) {
                    stats.sessions.removeAt(0)
                }
                activePkg = pkg
                activeStartMs = now
                persist(context)
            } else if (hadActive) {
                persist(context)
            }
        }
    }

    private fun isTrackedLocked(pkg: String): Boolean {
        return trackedPackages.contains(pkg) || IntegrateTrackingBridge.getTrackedPackages().contains(pkg)
    }

    fun onScreenOff(context: Context) {
        synchronized(lock) {
            ensureLoaded(context)
            if (activePkg != null) {
                flushActiveLocked(System.currentTimeMillis())
                persist(context)
            }
        }
    }

    fun setTracked(context: Context, pkg: String, track: Boolean): List<String> {
        synchronized(lock) {
            ensureLoaded(context)
            if (track) {
                trackedPackages.add(pkg)
            } else {
                trackedPackages.remove(pkg)
                if (activePkg == pkg) {
                    flushActiveLocked(System.currentTimeMillis())
                }
            }
            persist(context)
            return (trackedPackages + IntegrateTrackingBridge.getTrackedPackages()).distinct().sorted()
        }
    }

    fun getTrackedPackages(context: Context): List<String> {
        synchronized(lock) {
            ensureLoaded(context)
            val ext = IntegrateTrackingBridge.getTrackedPackages()
            if (ext.isNotEmpty() && !trackedPackages.containsAll(ext)) {
                trackedPackages.addAll(ext)
                persist(context)
            }
            return trackedPackages.sorted()
        }
    }

    fun getAppHistoryPayload(context: Context, pkg: String): Map<String, Any> {
        synchronized(lock) {
            ensureLoaded(context)
            val now = System.currentTimeMillis()
            // Include live elapsed time if currently in foreground without mutating session count
            val liveExtraMs = if (activePkg == pkg && activeStartMs > 0L) (now - activeStartMs).coerceAtLeast(0L) else 0L
            val today = todayStr(now)
            val dayMap = history[pkg] ?: emptyMap()
            val todayStats = dayMap[today]
            val opensToday = todayStats?.openCount ?: 0
            val totalTodayMs = (todayStats?.totalMs ?: 0L) + liveExtraMs

            val sessionsList = (todayStats?.sessions ?: emptyList()).mapIndexed { idx, s ->
                val isLiveLast = (idx == (todayStats?.sessions?.lastIndex ?: -1)) && liveExtraMs > 0L
                mapOf(
                    "startMs" to s.startMs,
                    "durationMs" to (s.durationMs + if (isLiveLast) liveExtraMs else 0L)
                )
            }.reversed()

            val dailyList = dayMap.keys.sortedDescending().take(MAX_DAYS).map { d ->
                val st = dayMap[d]!!
                val extra = if (d == today) liveExtraMs else 0L
                mapOf(
                    "date" to d,
                    "opens" to st.openCount,
                    "totalMs" to (st.totalMs + extra)
                )
            }

            return mapOf(
                "packageName" to pkg,
                "tracked" to isTrackedLocked(pkg),
                "opensToday" to opensToday,
                "totalTodayMs" to totalTodayMs,
                "sessions" to sessionsList,
                "daily" to dailyList
            )
        }
    }
}
