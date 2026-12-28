package com.integrate.app.data.storage

import android.app.Application
import android.graphics.Bitmap
import com.integrate.app.data.config.TrackingConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class InternalSessionFileStoreTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private lateinit var store: InternalSessionFileStore
    private lateinit var rootDir: File

    @Before
    fun setUp() {
        rootDir = tempFolder.newFolder("app_files")
        store = InternalSessionFileStore(
            rootDir = rootDir,
            config = TrackingConfig(maxImageWidthPx = 1080, webpQuality = 75)
        )
    }

    @Test
    fun saveFrame_scalesOversizedBitmapAndWritesToStaging() {
        val bitmap = Bitmap.createBitmap(2160, 3840, Bitmap.Config.ARGB_8888)
        val stored = store.saveFrame("session-1", isCommitted = false, sequenceIndex = 0, bitmap = bitmap)
        bitmap.recycle()

        assertEquals("sessions_staging/session-1/frame_00000.webp", stored.relativePath)
        assertEquals(1080, stored.widthPx)
        assertEquals(1920, stored.heightPx)
        assertTrue(stored.fileSizeBytes > 0)
        assertTrue(store.resolveFrameFile(stored.relativePath).exists())
    }

    @Test
    fun promoteStaging_movesFilesToSessionsAndRemovesStagingDir() {
        val bitmap = Bitmap.createBitmap(400, 800, Bitmap.Config.ARGB_8888)
        val staged0 = store.saveFrame("session-2", isCommitted = false, sequenceIndex = 0, bitmap = bitmap)
        val staged1 = store.saveFrame("session-2", isCommitted = false, sequenceIndex = 1, bitmap = bitmap)
        bitmap.recycle()

        val mapping = store.promoteStaging(
            sessionId = "session-2",
            stagedRelativePaths = listOf(staged0.relativePath, staged1.relativePath)
        )

        val committed0 = mapping.getValue(staged0.relativePath)
        val committed1 = mapping.getValue(staged1.relativePath)
        assertEquals("sessions/session-2/frame_00000.webp", committed0)
        assertEquals("sessions/session-2/frame_00001.webp", committed1)
        assertTrue(store.resolveFrameFile(committed0).exists())
        assertTrue(store.resolveFrameFile(committed1).exists())
        assertFalse(File(rootDir, "sessions_staging/session-2").exists())
    }

    @Test
    fun discardAndCleanup_removesOnlyStagingOrDeletedSession() {
        val bitmap = Bitmap.createBitmap(200, 200, Bitmap.Config.ARGB_8888)
        val staged = store.saveFrame("staged-orphan", isCommitted = false, sequenceIndex = 0, bitmap = bitmap)
        val committed = store.saveFrame("committed-1", isCommitted = true, sequenceIndex = 0, bitmap = bitmap)
        bitmap.recycle()

        store.cleanupOrphanedStaging()
        assertFalse(File(rootDir, staged.relativePath).exists())
        assertTrue(store.resolveFrameFile(committed.relativePath).exists())

        store.deleteCommittedSession("committed-1")
        assertFalse(File(rootDir, "sessions/committed-1").exists())
    }

    @Test(expected = IllegalArgumentException::class)
    fun resolveFrameFile_rejectsPathTraversal() {
        store.resolveFrameFile("../outside.webp")
    }
}
