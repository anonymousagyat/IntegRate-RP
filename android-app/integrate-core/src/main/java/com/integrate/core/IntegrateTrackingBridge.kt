package com.integrate.core

/**
 * Snapshot of a currently active (unstaged / in-progress) capture session supplied
 * by a blended host application.
 */
data class LiveFrameSnapshot(
    val sequenceIndex: Int,
    val capturedAtEpochMs: Long,
    val relativeFilePath: String,
    val widthPx: Int,
    val heightPx: Int,
    val fileSizeBytes: Long
)

data class LiveSessionSnapshot(
    val sessionId: String,
    val packageName: String,
    val appName: String,
    val startedAtEpochMs: Long,
    val endedAtEpochMs: Long,
    val frames: List<LiveFrameSnapshot>,
    val status: String = "LIVE"
)

/**
 * App-agnostic hook interface allowing a host application (such as Project T) to blend
 * its Accessibility tracking toggle, live staging session state, Room queries, and session
 * deletion cleanly into :integrate-core without coupling SDK dependencies to host modules.
 */
interface ExternalAppTrackerAdapter {
    suspend fun setTracked(packageName: String, displayName: String, tracked: Boolean)
    fun getTrackedPackages(): Set<String>
    fun getLiveSession(): LiveSessionSnapshot?
    suspend fun getCommittedSessions(): List<LiveSessionSnapshot>? = null
    suspend fun deleteSession(sessionId: String): Boolean
}

object IntegrateTrackingBridge {
    @Volatile
    private var adapter: ExternalAppTrackerAdapter? = null

    @JvmStatic
    fun register(trackerAdapter: ExternalAppTrackerAdapter) {
        adapter = trackerAdapter
    }

    @JvmStatic
    fun isRegistered(): Boolean = adapter != null

    @JvmStatic
    fun getTrackedPackages(): Set<String> {
        return runCatching { adapter?.getTrackedPackages() }.getOrNull() ?: emptySet()
    }

    suspend fun setTracked(packageName: String, displayName: String, tracked: Boolean) {
        runCatching {
            adapter?.setTracked(packageName, displayName, tracked)
        }
    }

    fun getLiveSession(): LiveSessionSnapshot? {
        return runCatching { adapter?.getLiveSession() }.getOrNull()
    }

    suspend fun getCommittedSessions(): List<LiveSessionSnapshot>? {
        val current = adapter ?: return null
        return runCatching { current.getCommittedSessions() }.getOrNull()
    }

    suspend fun deleteSession(sessionId: String): Boolean {
        val current = adapter ?: return false
        return runCatching { current.deleteSession(sessionId) }.getOrDefault(false)
    }
}
