package com.integrate.app.data.storage

import android.content.Context
import android.graphics.Bitmap
import android.os.Build
import com.integrate.app.data.config.TrackingConfig
import java.io.File
import java.io.FileOutputStream
import java.util.Locale
import kotlin.math.roundToInt

data class StoredFrameFile(
    val relativePath: String,
    val widthPx: Int,
    val heightPx: Int,
    val fileSizeBytes: Long
)

interface SessionFileStore {
    fun saveFrame(
        sessionId: String,
        isCommitted: Boolean,
        sequenceIndex: Int,
        bitmap: Bitmap
    ): StoredFrameFile

    fun promoteStaging(
        sessionId: String,
        stagedRelativePaths: List<String>
    ): Map<String, String>

    fun discardStaging(sessionId: String)
    fun deleteCommittedSession(sessionId: String)
    fun deleteAllCommittedSessions()
    fun totalCommittedBytes(): Long
    fun deleteRelativeFile(relativePath: String)
    fun cleanupOrphanedStaging()
    fun resolveFrameFile(relativePath: String): File
}

class InternalSessionFileStore(
    private val rootDir: File,
    private val config: TrackingConfig = TrackingConfig()
) : SessionFileStore {

    constructor(context: Context, config: TrackingConfig = TrackingConfig()) : this(
        rootDir = context.filesDir,
        config = config
    )

    private val stagingRoot: File
        get() = File(rootDir, STAGING_DIR)

    private val committedRoot: File
        get() = File(rootDir, SESSIONS_DIR)

    override fun saveFrame(
        sessionId: String,
        isCommitted: Boolean,
        sequenceIndex: Int,
        bitmap: Bitmap
    ): StoredFrameFile {
        validateSegment(sessionId)
        val folderPrefix = if (isCommitted) SESSIONS_DIR else STAGING_DIR
        val sessionDir = File(rootDir, "$folderPrefix/$sessionId").apply { mkdirs() }
        val fileName = String.format(Locale.US, "frame_%05d.webp", sequenceIndex)
        val targetFile = File(sessionDir, fileName)
        val tempFile = File(sessionDir, "$fileName.tmp")

        val scaledBitmap = scaleIfNeeded(bitmap, config.maxImageWidthPx)
        try {
            FileOutputStream(tempFile).use { output ->
                val format = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    Bitmap.CompressFormat.WEBP_LOSSY
                } else {
                    @Suppress("DEPRECATION")
                    Bitmap.CompressFormat.WEBP
                }
                val ok = scaledBitmap.compress(format, config.webpQuality, output)
                check(ok) { "Failed to compress screenshot bitmap to WebP" }
                output.fd.sync()
            }
            if (targetFile.exists()) {
                targetFile.delete()
            }
            if (!tempFile.renameTo(targetFile)) {
                tempFile.copyTo(targetFile, overwrite = true)
                tempFile.delete()
            }
            return StoredFrameFile(
                relativePath = "$folderPrefix/$sessionId/$fileName",
                widthPx = scaledBitmap.width,
                heightPx = scaledBitmap.height,
                fileSizeBytes = targetFile.length()
            )
        } finally {
            if (scaledBitmap !== bitmap) {
                scaledBitmap.recycle()
            }
            if (tempFile.exists()) {
                tempFile.delete()
            }
        }
    }

    override fun promoteStaging(
        sessionId: String,
        stagedRelativePaths: List<String>
    ): Map<String, String> {
        validateSegment(sessionId)
        val sourceDir = File(stagingRoot, sessionId)
        val destDir = File(committedRoot, sessionId)
        committedRoot.mkdirs()

        if (sourceDir.exists()) {
            if (destDir.exists()) {
                destDir.deleteRecursively()
            }
            if (!sourceDir.renameTo(destDir)) {
                sourceDir.copyRecursively(destDir, overwrite = true)
                sourceDir.deleteRecursively()
            }
        } else {
            destDir.mkdirs()
        }

        val stagingPrefix = "$STAGING_DIR/$sessionId/"
        val committedPrefix = "$SESSIONS_DIR/$sessionId/"
        return stagedRelativePaths.associateWith { oldPath ->
            if (oldPath.startsWith(stagingPrefix)) {
                committedPrefix + oldPath.removePrefix(stagingPrefix)
            } else {
                oldPath
            }
        }
    }

    override fun discardStaging(sessionId: String) {
        validateSegment(sessionId)
        File(stagingRoot, sessionId).deleteRecursively()
    }

    override fun deleteCommittedSession(sessionId: String) {
        validateSegment(sessionId)
        File(committedRoot, sessionId).deleteRecursively()
        File(stagingRoot, sessionId).deleteRecursively()
    }

    override fun deleteAllCommittedSessions() {
        if (committedRoot.exists()) {
            committedRoot.deleteRecursively()
        }
        if (stagingRoot.exists()) {
            stagingRoot.deleteRecursively()
        }
    }

    override fun totalCommittedBytes(): Long {
        if (!committedRoot.exists()) return 0L
        return committedRoot.walkTopDown()
            .filter { it.isFile }
            .sumOf { it.length() }
    }

    override fun deleteRelativeFile(relativePath: String) {
        val file = resolveFrameFile(relativePath)
        if (file.exists()) {
            file.delete()
        }
        val parent = file.parentFile
        if (parent != null && parent.isDirectory && parent.listFiles().isNullOrEmpty()) {
            parent.delete()
        }
    }

    override fun cleanupOrphanedStaging() {
        if (stagingRoot.exists()) {
            stagingRoot.deleteRecursively()
        }
    }

    override fun resolveFrameFile(relativePath: String): File {
        require(relativePath.isNotBlank()) { "Relative path must not be blank" }
        val rootCanonical = rootDir.canonicalFile
        val target = File(rootCanonical, relativePath).canonicalFile
        val rootPath = rootCanonical.path
        val targetPath = target.path
        require(targetPath.startsWith(rootPath + File.separator)) {
            "Path escapes internal storage root: $relativePath"
        }
        return target
    }

    private fun scaleIfNeeded(source: Bitmap, maxWidthPx: Int): Bitmap {
        if (source.width <= maxWidthPx || maxWidthPx <= 0) {
            return source
        }
        val ratio = maxWidthPx.toFloat() / source.width.toFloat()
        val targetHeight = (source.height * ratio).roundToInt().coerceAtLeast(1)
        return Bitmap.createScaledBitmap(source, maxWidthPx, targetHeight, true)
    }

    private fun validateSegment(segment: String) {
        require(
            segment.isNotBlank() &&
                !segment.contains('/') &&
                !segment.contains('\\') &&
                !segment.contains("..")
        ) {
            "Invalid directory segment: $segment"
        }
    }

    companion object {
        const val STAGING_DIR = "sessions_staging"
        const val SESSIONS_DIR = "sessions"
    }
}
