package com.integrate.app.data.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import kotlinx.coroutines.flow.Flow

@Dao
interface TrackedAppDao {

    @Query("SELECT * FROM tracked_apps ORDER BY displayName COLLATE NOCASE ASC")
    fun observeAll(): Flow<List<TrackedAppEntity>>

    @Query("SELECT packageName FROM tracked_apps WHERE isEnabled = 1")
    fun observeEnabledPackages(): Flow<List<String>>

    @Query("SELECT packageName FROM tracked_apps WHERE isEnabled = 1")
    suspend fun getEnabledPackagesOnce(): List<String>

    @Query("SELECT * FROM tracked_apps WHERE packageName = :packageName LIMIT 1")
    suspend fun getByPackage(packageName: String): TrackedAppEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: TrackedAppEntity)

    @Query("UPDATE tracked_apps SET isEnabled = :enabled WHERE packageName = :packageName")
    suspend fun setEnabled(packageName: String, enabled: Boolean)
}

@Dao
interface SessionDao {

    @Query("SELECT * FROM sessions ORDER BY startedAtEpochMs DESC")
    fun observeAllSessions(): Flow<List<SessionEntity>>

    @Query("SELECT * FROM sessions ORDER BY startedAtEpochMs DESC LIMIT :limit")
    suspend fun getRecentSessionsOnce(limit: Int): List<SessionEntity>

    @Query("SELECT * FROM sessions WHERE packageName = :packageName ORDER BY startedAtEpochMs DESC")
    fun observeSessionsForApp(packageName: String): Flow<List<SessionEntity>>

    @Query("SELECT * FROM sessions WHERE sessionId = :sessionId LIMIT 1")
    fun observeById(sessionId: String): Flow<SessionEntity?>

    @Query("SELECT * FROM sessions WHERE sessionId = :sessionId LIMIT 1")
    suspend fun getById(sessionId: String): SessionEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(session: SessionEntity)

    @Query(
        """
        UPDATE sessions
        SET endedAtEpochMs = :endedAtEpochMs,
            durationMs = :durationMs,
            frameCount = :frameCount,
            coverFrameRelativePath = :coverFrameRelativePath,
            status = :status
        WHERE sessionId = :sessionId
        """
    )
    suspend fun finalizeSession(
        sessionId: String,
        endedAtEpochMs: Long,
        durationMs: Long,
        frameCount: Int,
        coverFrameRelativePath: String?,
        status: String
    )

    @Query(
        """
        UPDATE sessions
        SET frameCount = :frameCount,
            coverFrameRelativePath = :coverFrameRelativePath
        WHERE sessionId = :sessionId
        """
    )
    suspend fun updateFrameStats(
        sessionId: String,
        frameCount: Int,
        coverFrameRelativePath: String?
    )

    @Query(
        """
        UPDATE sessions
        SET status = :fallbackStatus,
            endedAtEpochMs = COALESCE(
                (SELECT MAX(f.capturedAtEpochMs) FROM screenshot_frames f WHERE f.sessionId = sessions.sessionId),
                endedAtEpochMs
            ),
            durationMs = MAX(
                0,
                COALESCE(
                    (SELECT MAX(f.capturedAtEpochMs) FROM screenshot_frames f WHERE f.sessionId = sessions.sessionId),
                    endedAtEpochMs
                ) - startedAtEpochMs
            ),
            frameCount = (SELECT COUNT(*) FROM screenshot_frames f WHERE f.sessionId = sessions.sessionId)
        WHERE status = 'ACTIVE' AND sessionId != :excludeSessionId
        """
    )
    suspend fun finalizeOrphanedActiveSessions(
        fallbackStatus: String,
        excludeSessionId: String
    )

    @Query("DELETE FROM sessions WHERE sessionId = :sessionId")
    suspend fun deleteById(sessionId: String)

    @Query("DELETE FROM sessions")
    suspend fun deleteAll()
}

@Dao
interface ScreenshotFrameDao {

    @Query("SELECT * FROM screenshot_frames WHERE sessionId = :sessionId ORDER BY sequenceIndex ASC")
    fun observeFramesForSession(sessionId: String): Flow<List<ScreenshotFrameEntity>>

    @Query("SELECT * FROM screenshot_frames WHERE sessionId = :sessionId ORDER BY sequenceIndex ASC")
    suspend fun getFramesForSession(sessionId: String): List<ScreenshotFrameEntity>

    @Query("SELECT * FROM screenshot_frames WHERE frameId = :frameId LIMIT 1")
    suspend fun getFrameById(frameId: Long): ScreenshotFrameEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(frame: ScreenshotFrameEntity): Long

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertAll(frames: List<ScreenshotFrameEntity>)

    @Query("DELETE FROM screenshot_frames WHERE frameId = :frameId")
    suspend fun deleteFrameById(frameId: Long)
}
