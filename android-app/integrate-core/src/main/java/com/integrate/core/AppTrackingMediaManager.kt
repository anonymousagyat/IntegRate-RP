package com.integrate.core

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.os.Build
import android.util.Base64
import java.io.File

/**
 * Read/delete bridge for blended parental-control session screenshots stored in the host
 * app's SQLite Room database (`projectt_parental.db`) and private `filesDir` directories
 * (`sessions/<sessionId>/` and live `< 30s` `sessions_staging/<sessionId>/`).
 */
object AppTrackingMediaManager {
    private const val DB_NAME = "projectt_parental.db"
    private const val SESSIONS_DIR = "sessions"
    private const val STAGING_DIR = "sessions_staging"
    private const val MAX_SESSIONS = 120
    private const val MAX_IMAGE_BYTES = 2 * 1024 * 1024

    fun isSupported(context: Context): Boolean {
        val appContext = context.applicationContext
        return IntegrateTrackingBridge.isRegistered() ||
            InternalTrackerEngine.isEnabledForCore(appContext) ||
            appContext.getDatabasePath(DB_NAME).exists()
    }

    suspend fun listSessions(context: Context): List<Map<String, Any>> {
        val appContext = context.applicationContext
        val filesRoot = runCatching { appContext.filesDir.canonicalFile }.getOrNull() ?: return emptyList()
        val sessions = ArrayList<Map<String, Any>>()
        val seenSessionIds = HashSet<String>()

        fun buildSessionPayload(snap: LiveSessionSnapshot, defaultStatus: String): Map<String, Any>? {
            if (snap.sessionId.isBlank()) return null
            val validFrames = snap.frames.mapNotNull { f ->
                val resolved = resolveSafeFile(filesRoot, f.relativeFilePath) ?: return@mapNotNull null
                mapOf<String, Any>(
                    "sequenceIndex" to f.sequenceIndex,
                    "capturedAtEpochMs" to f.capturedAtEpochMs,
                    "relativeFilePath" to toCanonicalRelPath(filesRoot, resolved, f.relativeFilePath),
                    "widthPx" to f.widthPx,
                    "heightPx" to f.heightPx,
                    "fileSizeBytes" to resolved.length().coerceAtLeast(f.fileSizeBytes)
                )
            }
            if (validFrames.isEmpty()) return null
            val lastMs = validFrames.maxOfOrNull { (it["capturedAtEpochMs"] as? Number)?.toLong() ?: 0L }
                ?.coerceAtLeast(snap.endedAtEpochMs) ?: snap.endedAtEpochMs
            return mapOf(
                "sessionId" to snap.sessionId,
                "packageName" to snap.packageName,
                "appName" to snap.appName.ifBlank { snap.packageName },
                "startedAtEpochMs" to snap.startedAtEpochMs,
                "endedAtEpochMs" to lastMs,
                "durationMs" to (lastMs - snap.startedAtEpochMs).coerceAtLeast(0L),
                "frameCount" to validFrames.size,
                "status" to (snap.status.ifBlank { defaultStatus }),
                "frames" to validFrames
            )
        }

        // 1. Live active/staging session (< 30s before DB commit, or currently active)
        val live = IntegrateTrackingBridge.getLiveSession() ?: InternalTrackerEngine.getLiveSessionSnapshot()
        if (live != null && seenSessionIds.add(live.sessionId)) {
            buildSessionPayload(live, "LIVE")?.let { sessions.add(it) }
                ?: seenSessionIds.remove(live.sessionId)
        }

        // 2. Committed / active DB sessions directly via Room DAO bridge (WAL-safe)
        val roomSessions = IntegrateTrackingBridge.getCommittedSessions()
        if (roomSessions != null) {
            for (rs in roomSessions) {
                if (seenSessionIds.contains(rs.sessionId)) continue
                val built = buildSessionPayload(rs, "COMPLETED") ?: continue
                seenSessionIds.add(rs.sessionId)
                sessions.add(built)
            }
            return sessions
        }

        // 3. Fallback: read projectt_parental.db via SQLite if bridge DAO list isn't provided
        val dbFile = appContext.getDatabasePath(DB_NAME)
        if (dbFile.exists()) {
            runCatching {
                SQLiteDatabase.openDatabase(dbFile.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
                    val frameQuery =
                        "SELECT sequenceIndex, capturedAtEpochMs, relativeFilePath, widthPx, heightPx, fileSizeBytes " +
                            "FROM screenshot_frames WHERE sessionId = ? ORDER BY sequenceIndex ASC"
                    db.rawQuery(
                        "SELECT sessionId, packageName, appName, startedAtEpochMs, endedAtEpochMs, durationMs, status " +
                            "FROM sessions ORDER BY startedAtEpochMs DESC LIMIT ?",
                        arrayOf(MAX_SESSIONS.toString())
                    ).use { cursor ->
                        while (cursor.moveToNext()) {
                            val sessionId = cursor.getString(0) ?: continue
                            if (seenSessionIds.contains(sessionId)) continue
                            val packageName = cursor.getString(1) ?: ""
                            val appName = cursor.getString(2) ?: packageName
                            val startedAt = cursor.getLong(3)
                            val endedAt = cursor.getLong(4)
                            val durationMs = cursor.getLong(5)
                            val status = cursor.getString(6) ?: "COMPLETED"

                            val frames = ArrayList<Map<String, Any>>()
                            db.rawQuery(frameQuery, arrayOf(sessionId)).use { fCur ->
                                while (fCur.moveToNext()) {
                                    val relPath = fCur.getString(2) ?: continue
                                    val resolved = resolveSafeFile(filesRoot, relPath) ?: continue
                                    frames.add(
                                        mapOf(
                                            "sequenceIndex" to fCur.getInt(0),
                                            "capturedAtEpochMs" to fCur.getLong(1),
                                            "relativeFilePath" to toCanonicalRelPath(filesRoot, resolved, relPath),
                                            "widthPx" to fCur.getInt(3),
                                            "heightPx" to fCur.getInt(4),
                                            "fileSizeBytes" to resolved.length().coerceAtLeast(fCur.getLong(5))
                                        )
                                    )
                                }
                            }
                            if (frames.isEmpty()) continue
                            seenSessionIds.add(sessionId)
                            sessions.add(
                                mapOf(
                                    "sessionId" to sessionId,
                                    "packageName" to packageName,
                                    "appName" to appName.ifBlank { packageName },
                                    "startedAtEpochMs" to startedAt,
                                    "endedAtEpochMs" to endedAt,
                                    "durationMs" to durationMs,
                                    "frameCount" to frames.size,
                                    "status" to status,
                                    "frames" to frames
                                )
                            )
                        }
                    }
                }
            }
        }

        return sessions
    }

    fun readImageBase64(context: Context, relPath: String): Map<String, Any> {
        val clean = relPath.trim()
        if (clean.isBlank()) {
            return mapOf("success" to false, "path" to clean, "error" to "Empty path")
        }
        val filesRoot = runCatching { context.applicationContext.filesDir.canonicalFile }.getOrNull()
            ?: return mapOf("success" to false, "path" to clean, "error" to "Storage unavailable")
        val target = resolveSafeFile(filesRoot, clean)
            ?: return mapOf("success" to false, "path" to clean, "error" to "Image not found")
        val size = target.length()
        if (size <= 0L || size > MAX_IMAGE_BYTES) {
            return mapOf("success" to false, "path" to clean, "error" to "Invalid image size ($size)")
        }
        return try {
            val bytes = target.readBytes()
            val ext = target.extension.lowercase()
            val mimeType = when (ext) {
                "png" -> "image/png"
                "jpg", "jpeg" -> "image/jpeg"
                else -> "image/webp"
            }
            mapOf(
                "success" to true,
                "path" to clean,
                "mimeType" to mimeType,
                "sizeBytes" to bytes.size,
                "base64" to Base64.encodeToString(bytes, Base64.NO_WRAP)
            )
        } catch (t: Throwable) {
            mapOf("success" to false, "path" to clean, "error" to (t.message ?: "Read failed"))
        }
    }

    suspend fun deleteSession(context: Context, sessionId: String): Boolean {
        val cleanId = sessionId.trim()
        if (cleanId.isBlank() || cleanId.contains('/') || cleanId.contains('\\') || cleanId.contains("..")) {
            return false
        }
        if (IntegrateTrackingBridge.isRegistered()) {
            if (IntegrateTrackingBridge.deleteSession(cleanId)) return true
        }
        InternalTrackerEngine.discardSessionIfActive(context, cleanId)
        val appContext = context.applicationContext
        val dbFile = appContext.getDatabasePath(DB_NAME)
        if (dbFile.exists()) {
            runCatching {
                SQLiteDatabase.openDatabase(dbFile.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
                    db.execSQL("PRAGMA foreign_keys=ON")
                    db.delete("sessions", "sessionId = ?", arrayOf(cleanId))
                }
            }
        }
        runCatching {
            val filesDir = appContext.filesDir
            File(filesDir, "$SESSIONS_DIR/$cleanId").deleteRecursively()
            File(filesDir, "$STAGING_DIR/$cleanId").deleteRecursively()
        }
        return true
    }

    private fun resolveSafeFile(filesRoot: File, relPath: String): File? {
        val candidates = ArrayList<String>(2)
        candidates.add(relPath)
        // Seamless fallback if a live staging session was promoted to committed while browsing
        if (relPath.startsWith("$STAGING_DIR/")) {
            candidates.add("$SESSIONS_DIR/" + relPath.removePrefix("$STAGING_DIR/"))
        }
        val rootPrefix = filesRoot.path.trimEnd(File.separatorChar) + File.separator
        for (candidate in candidates) {
            val f = runCatching { File(filesRoot, candidate).canonicalFile }.getOrNull() ?: continue
            if (f.path.startsWith(rootPrefix) && f.isFile && f.exists()) {
                return f
            }
        }
        return null
    }

    private fun toCanonicalRelPath(filesRoot: File, resolved: File, fallback: String): String {
        val rootPrefix = filesRoot.path.trimEnd(File.separatorChar) + File.separator
        return if (resolved.path.startsWith(rootPrefix)) {
            resolved.path.removePrefix(rootPrefix).replace('\\', '/')
        } else {
            fallback
        }
    }
}
