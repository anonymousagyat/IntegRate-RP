package com.integrate.core

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

/**
 * Lightweight zero-dependency SQLiteOpenHelper implementing the exact `projectt_parental.db`
 * schema (`sessions` + `screenshot_frames` with CASCADE delete) when an integrated host app
 * uses `:integrate-core`'s built-in Tracker engine without external Room dependencies.
 */
internal class InternalTrackerDatabase private constructor(
    context: Context
) : SQLiteOpenHelper(context.applicationContext, DB_NAME, null, DB_VERSION) {

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.setForeignKeyConstraintsEnabled(true)
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                sessionId TEXT NOT NULL PRIMARY KEY,
                packageName TEXT NOT NULL,
                appName TEXT NOT NULL,
                startedAtEpochMs INTEGER NOT NULL,
                endedAtEpochMs INTEGER NOT NULL,
                durationMs INTEGER NOT NULL,
                frameCount INTEGER NOT NULL,
                coverFrameRelativePath TEXT,
                status TEXT NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS index_sessions_packageName ON sessions(packageName)")
        db.execSQL("CREATE INDEX IF NOT EXISTS index_sessions_startedAtEpochMs ON sessions(startedAtEpochMs)")

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS screenshot_frames (
                frameId INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
                sessionId TEXT NOT NULL,
                sequenceIndex INTEGER NOT NULL,
                capturedAtEpochMs INTEGER NOT NULL,
                relativeOffsetMs INTEGER NOT NULL,
                relativeFilePath TEXT NOT NULL,
                widthPx INTEGER NOT NULL,
                heightPx INTEGER NOT NULL,
                fileSizeBytes INTEGER NOT NULL,
                FOREIGN KEY(sessionId) REFERENCES sessions(sessionId) ON DELETE CASCADE
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS index_screenshot_frames_sessionId_sequenceIndex ON screenshot_frames(sessionId, sequenceIndex)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        onCreate(db)
    }

    fun insertSessionWithFrames(
        sessionId: String,
        packageName: String,
        appName: String,
        startedAtEpochMs: Long,
        endedAtEpochMs: Long,
        status: String,
        frames: List<LiveFrameSnapshot>
    ) {
        if (frames.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            val resolvedEnd = endedAtEpochMs.coerceAtLeast(startedAtEpochMs)
            val sessionValues = ContentValues().apply {
                put("sessionId", sessionId)
                put("packageName", packageName)
                put("appName", appName)
                put("startedAtEpochMs", startedAtEpochMs)
                put("endedAtEpochMs", resolvedEnd)
                put("durationMs", (resolvedEnd - startedAtEpochMs).coerceAtLeast(0L))
                put("frameCount", frames.size)
                put("coverFrameRelativePath", frames.firstOrNull()?.relativeFilePath)
                put("status", status)
            }
            db.insertWithOnConflict("sessions", null, sessionValues, SQLiteDatabase.CONFLICT_REPLACE)

            for (f in frames) {
                val fv = ContentValues().apply {
                    put("sessionId", sessionId)
                    put("sequenceIndex", f.sequenceIndex)
                    put("capturedAtEpochMs", f.capturedAtEpochMs)
                    put("relativeOffsetMs", (f.capturedAtEpochMs - startedAtEpochMs).coerceAtLeast(0L))
                    put("relativeFilePath", f.relativeFilePath)
                    put("widthPx", f.widthPx)
                    put("heightPx", f.heightPx)
                    put("fileSizeBytes", f.fileSizeBytes)
                }
                db.insert("screenshot_frames", null, fv)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun appendCommittedFrame(
        sessionId: String,
        startedAtEpochMs: Long,
        frame: LiveFrameSnapshot
    ) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val fv = ContentValues().apply {
                put("sessionId", sessionId)
                put("sequenceIndex", frame.sequenceIndex)
                put("capturedAtEpochMs", frame.capturedAtEpochMs)
                put("relativeOffsetMs", (frame.capturedAtEpochMs - startedAtEpochMs).coerceAtLeast(0L))
                put("relativeFilePath", frame.relativeFilePath)
                put("widthPx", frame.widthPx)
                put("heightPx", frame.heightPx)
                put("fileSizeBytes", frame.fileSizeBytes)
            }
            db.insert("screenshot_frames", null, fv)

            db.execSQL(
                """
                UPDATE sessions
                SET endedAtEpochMs = MAX(endedAtEpochMs, ?),
                    durationMs = MAX(0, MAX(endedAtEpochMs, ?) - startedAtEpochMs),
                    frameCount = frameCount + 1,
                    coverFrameRelativePath = COALESCE(coverFrameRelativePath, ?)
                WHERE sessionId = ?
                """.trimIndent(),
                arrayOf<Any>(frame.capturedAtEpochMs, frame.capturedAtEpochMs, frame.relativeFilePath, sessionId)
            )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun finalizeSession(sessionId: String, startedAtEpochMs: Long, endedAtEpochMs: Long, status: String) {
        val db = writableDatabase
        val safeEnd = endedAtEpochMs.coerceAtLeast(startedAtEpochMs)
        val cv = ContentValues().apply {
            put("endedAtEpochMs", safeEnd)
            put("durationMs", (safeEnd - startedAtEpochMs).coerceAtLeast(0L))
            put("status", status)
        }
        db.update("sessions", cv, "sessionId = ?", arrayOf(sessionId))
    }

    fun finalizeOrphanedActiveSessions(activeSessionId: String? = null) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val args = if (!activeSessionId.isNullOrBlank()) {
                arrayOf(activeSessionId)
            } else {
                emptyArray()
            }
            val whereClause = if (!activeSessionId.isNullOrBlank()) {
                "status = 'ACTIVE' AND sessionId != ?"
            } else {
                "status = 'ACTIVE'"
            }
            db.rawQuery(
                "SELECT sessionId, startedAtEpochMs, endedAtEpochMs FROM sessions WHERE $whereClause",
                args
            ).use { cur ->
                while (cur.moveToNext()) {
                    val sid = cur.getString(0) ?: continue
                    val startMs = cur.getLong(1)
                    var endMs = cur.getLong(2)
                    db.rawQuery(
                        "SELECT MAX(capturedAtEpochMs) FROM screenshot_frames WHERE sessionId = ?",
                        arrayOf(sid)
                    ).use { fCur ->
                        if (fCur.moveToFirst() && !fCur.isNull(0)) {
                            endMs = endMs.coerceAtLeast(fCur.getLong(0))
                        }
                    }
                    finalizeSession(sid, startMs, endMs, "INTERRUPTED")
                }
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    companion object {
        private const val DB_NAME = "projectt_parental.db"
        private const val DB_VERSION = 1

        @Volatile
        private var instance: InternalTrackerDatabase? = null

        fun getInstance(context: Context): InternalTrackerDatabase {
            return instance ?: synchronized(this) {
                instance ?: InternalTrackerDatabase(context.applicationContext).also { instance = it }
            }
        }
    }
}
