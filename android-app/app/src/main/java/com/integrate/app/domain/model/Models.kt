package com.integrate.app.domain.model

import java.io.File

enum class SessionStatus {
    ACTIVE,
    COMPLETED,
    INTERRUPTED
}

data class InstalledAppInfo(
    val packageName: String,
    val displayName: String,
    val profileSerial: Long = 0L,
    val isCloneProfile: Boolean = false
)

data class TrackedApp(
    val packageName: String,
    val displayName: String,
    val isEnabled: Boolean,
    val addedAtEpochMs: Long
)

data class SessionSummary(
    val sessionId: String,
    val packageName: String,
    val appName: String,
    val startedAtEpochMs: Long,
    val endedAtEpochMs: Long,
    val durationMs: Long,
    val frameCount: Int,
    val coverFrameFile: File?,
    val status: SessionStatus
)

data class SlideshowFrame(
    val frameId: Long,
    val sequenceIndex: Int,
    val capturedAtEpochMs: Long,
    val relativeOffsetMs: Long,
    val file: File,
    val widthPx: Int,
    val heightPx: Int,
    val fileSizeBytes: Long
)

data class SessionSlideshow(
    val session: SessionSummary,
    val frames: List<SlideshowFrame>
)
