package com.integrate.app.data.repository

import androidx.room.withTransaction
import com.integrate.app.data.db.ScreenshotFrameDao
import com.integrate.app.data.db.ScreenshotFrameEntity
import com.integrate.app.data.db.SessionDao
import com.integrate.app.data.db.SessionEntity
import com.integrate.app.data.db.TrackDatabase
import com.integrate.app.data.storage.SessionFileStore
import com.integrate.app.domain.model.SessionSlideshow
import com.integrate.app.domain.model.SessionStatus
import com.integrate.app.domain.model.SessionSummary
import com.integrate.app.domain.model.SlideshowFrame
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import java.io.File

data class ProvisionalFrameRecord(
    val sequenceIndex: Int,
    val capturedAtEpochMs: Long,
    val relativeOffsetMs: Long,
    val stagedRelativePath: String,
    val widthPx: Int,
    val heightPx: Int,
    val fileSizeBytes: Long
)

class SessionRepository(
    private val database: TrackDatabase,
    private val sessionDao: SessionDao,
    private val frameDao: ScreenshotFrameDao,
    private val fileStore: SessionFileStore,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO
) {
    fun observeAllSessions(): Flow<List<SessionSummary>> {
        return sessionDao.observeAllSessions().map { list -> list.map { it.toDomain() } }
    }

    fun observeSessionsForApp(packageName: String): Flow<List<SessionSummary>> {
        return sessionDao.observeSessionsForApp(packageName).map { list -> list.map { it.toDomain() } }
    }

    fun observeSessionSlideshow(sessionId: String): Flow<SessionSlideshow?> {
        return combine(
            sessionDao.observeById(sessionId),
            frameDao.observeFramesForSession(sessionId)
        ) { sessionEntity, frameEntities ->
            sessionEntity?.let { entity ->
                SessionSlideshow(
                    session = entity.toDomain(),
                    frames = frameEntities.mapNotNull { it.toDomainOrNull() }
                )
            }
        }
    }

    suspend fun getSessionSlideshow(sessionId: String): SessionSlideshow? = withContext(ioDispatcher) {
        val entity = sessionDao.getById(sessionId) ?: return@withContext null
        val frames = frameDao.getFramesForSession(sessionId).mapNotNull { it.toDomainOrNull() }
        SessionSlideshow(session = entity.toDomain(), frames = frames)
    }

    suspend fun commitProvisionalSession(
        sessionId: String,
        packageName: String,
        appName: String,
        startedAtEpochMs: Long,
        lastUpdatedAtEpochMs: Long,
        provisionalFrames: List<ProvisionalFrameRecord>
    ): List<String> = withContext(ioDispatcher) {
        val pathMapping = fileStore.promoteStaging(
            sessionId = sessionId,
            stagedRelativePaths = provisionalFrames.map { it.stagedRelativePath }
        )

        val committedFrames = provisionalFrames.map { frame ->
            val committedPath = pathMapping[frame.stagedRelativePath] ?: frame.stagedRelativePath
            ScreenshotFrameEntity(
                sessionId = sessionId,
                sequenceIndex = frame.sequenceIndex,
                capturedAtEpochMs = frame.capturedAtEpochMs,
                relativeOffsetMs = frame.relativeOffsetMs,
                relativeFilePath = committedPath,
                widthPx = frame.widthPx,
                heightPx = frame.heightPx,
                fileSizeBytes = frame.fileSizeBytes
            )
        }

        val coverPath = committedFrames.firstOrNull()?.relativeFilePath
        val sessionEntity = SessionEntity(
            sessionId = sessionId,
            packageName = packageName,
            appName = appName,
            startedAtEpochMs = startedAtEpochMs,
            endedAtEpochMs = lastUpdatedAtEpochMs,
            durationMs = (lastUpdatedAtEpochMs - startedAtEpochMs).coerceAtLeast(0L),
            frameCount = committedFrames.size,
            coverFrameRelativePath = coverPath,
            status = SessionStatus.ACTIVE.name
        )

        database.withTransaction {
            sessionDao.insert(sessionEntity)
            if (committedFrames.isNotEmpty()) {
                frameDao.insertAll(committedFrames)
            }
        }

        committedFrames.map { it.relativeFilePath }
    }

    suspend fun appendCommittedFrame(
        sessionId: String,
        sequenceIndex: Int,
        capturedAtEpochMs: Long,
        relativeOffsetMs: Long,
        relativeFilePath: String,
        widthPx: Int,
        heightPx: Int,
        fileSizeBytes: Long
    ) = withContext(ioDispatcher) {
        database.withTransaction {
            frameDao.insert(
                ScreenshotFrameEntity(
                    sessionId = sessionId,
                    sequenceIndex = sequenceIndex,
                    capturedAtEpochMs = capturedAtEpochMs,
                    relativeOffsetMs = relativeOffsetMs,
                    relativeFilePath = relativeFilePath,
                    widthPx = widthPx,
                    heightPx = heightPx,
                    fileSizeBytes = fileSizeBytes
                )
            )
            val existing = sessionDao.getById(sessionId)
            if (existing != null) {
                val updatedCount = existing.frameCount + 1
                val cover = existing.coverFrameRelativePath ?: relativeFilePath
                sessionDao.updateFrameStats(
                    sessionId = sessionId,
                    frameCount = updatedCount,
                    coverFrameRelativePath = cover
                )
            }
        }
    }

    suspend fun finalizeSession(
        sessionId: String,
        endedAtEpochMs: Long,
        durationMs: Long,
        frameCount: Int,
        coverFrameRelativePath: String?,
        status: SessionStatus
    ) = withContext(ioDispatcher) {
        sessionDao.finalizeSession(
            sessionId = sessionId,
            endedAtEpochMs = endedAtEpochMs,
            durationMs = durationMs.coerceAtLeast(0L),
            frameCount = frameCount,
            coverFrameRelativePath = coverFrameRelativePath,
            status = status.name
        )
    }

    suspend fun deleteSession(sessionId: String) = withContext(ioDispatcher) {
        sessionDao.deleteById(sessionId)
        fileStore.deleteCommittedSession(sessionId)
    }

    suspend fun deleteAllSessions() = withContext(ioDispatcher) {
        sessionDao.deleteAll()
        fileStore.deleteAllCommittedSessions()
    }

    suspend fun calculateStorageBytes(): Long = withContext(ioDispatcher) {
        fileStore.totalCommittedBytes()
    }

    suspend fun deleteFrame(frameId: Long) = withContext(ioDispatcher) {
        val frame = frameDao.getFrameById(frameId) ?: return@withContext
        val sessionId = frame.sessionId

        var shouldDeleteWholeSession = false
        database.withTransaction {
            frameDao.deleteFrameById(frameId)
            val remaining = frameDao.getFramesForSession(sessionId)
            if (remaining.isEmpty()) {
                shouldDeleteWholeSession = true
                sessionDao.deleteById(sessionId)
            } else {
                sessionDao.updateFrameStats(
                    sessionId = sessionId,
                    frameCount = remaining.size,
                    coverFrameRelativePath = remaining.first().relativeFilePath
                )
            }
        }

        if (shouldDeleteWholeSession) {
            fileStore.deleteCommittedSession(sessionId)
        } else {
            fileStore.deleteRelativeFile(frame.relativeFilePath)
        }
    }

    private fun SessionEntity.toDomain(): SessionSummary {
        val parsedStatus = runCatching { SessionStatus.valueOf(status) }
            .getOrDefault(SessionStatus.COMPLETED)
        val coverFile = coverFrameRelativePath?.let { safeResolveFile(it) }
        return SessionSummary(
            sessionId = sessionId,
            packageName = packageName,
            appName = appName,
            startedAtEpochMs = startedAtEpochMs,
            endedAtEpochMs = endedAtEpochMs,
            durationMs = durationMs,
            frameCount = frameCount,
            coverFrameFile = coverFile,
            status = parsedStatus
        )
    }

    private fun ScreenshotFrameEntity.toDomainOrNull(): SlideshowFrame? {
        val resolved = safeResolveFile(relativeFilePath) ?: return null
        return SlideshowFrame(
            frameId = frameId,
            sequenceIndex = sequenceIndex,
            capturedAtEpochMs = capturedAtEpochMs,
            relativeOffsetMs = relativeOffsetMs,
            file = resolved,
            widthPx = widthPx,
            heightPx = heightPx,
            fileSizeBytes = fileSizeBytes
        )
    }

    private fun safeResolveFile(relativePath: String): File? {
        return runCatching { fileStore.resolveFrameFile(relativePath) }.getOrNull()
    }
}
