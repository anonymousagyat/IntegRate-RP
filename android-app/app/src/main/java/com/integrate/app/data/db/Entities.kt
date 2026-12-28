package com.integrate.app.data.db

import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(tableName = "tracked_apps")
data class TrackedAppEntity(
    @PrimaryKey
    val packageName: String,
    val displayName: String,
    val isEnabled: Boolean,
    val addedAtEpochMs: Long
)

@Entity(
    tableName = "sessions",
    indices = [
        Index(value = ["packageName"]),
        Index(value = ["startedAtEpochMs"])
    ]
)
data class SessionEntity(
    @PrimaryKey
    val sessionId: String,
    val packageName: String,
    val appName: String,
    val startedAtEpochMs: Long,
    val endedAtEpochMs: Long,
    val durationMs: Long,
    val frameCount: Int,
    val coverFrameRelativePath: String?,
    val status: String
)

@Entity(
    tableName = "screenshot_frames",
    foreignKeys = [
        ForeignKey(
            entity = SessionEntity::class,
            parentColumns = ["sessionId"],
            childColumns = ["sessionId"],
            onDelete = ForeignKey.CASCADE
        )
    ],
    indices = [
        Index(value = ["sessionId", "sequenceIndex"])
    ]
)
data class ScreenshotFrameEntity(
    @PrimaryKey(autoGenerate = true)
    val frameId: Long = 0L,
    val sessionId: String,
    val sequenceIndex: Int,
    val capturedAtEpochMs: Long,
    val relativeOffsetMs: Long,
    val relativeFilePath: String,
    val widthPx: Int,
    val heightPx: Int,
    val fileSizeBytes: Long
)
