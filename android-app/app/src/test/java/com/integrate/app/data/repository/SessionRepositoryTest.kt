package com.integrate.app.data.repository

import android.app.Application
import android.graphics.Bitmap
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.integrate.app.data.config.TrackingConfig
import com.integrate.app.data.db.TrackDatabase
import com.integrate.app.data.storage.InternalSessionFileStore
import com.integrate.app.domain.model.SessionStatus
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
class SessionRepositoryTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private lateinit var database: TrackDatabase
    private lateinit var fileStore: InternalSessionFileStore
    private lateinit var repository: SessionRepository
    private lateinit var rootDir: File

    @Before
    fun setUp() {
        database = Room.inMemoryDatabaseBuilder(
            ApplicationProvider.getApplicationContext(),
            TrackDatabase::class.java
        )
            .allowMainThreadQueries()
            .setQueryExecutor(Runnable::run)
            .setTransactionExecutor(Runnable::run)
            .build()

        rootDir = tempFolder.newFolder("files")
        fileStore = InternalSessionFileStore(rootDir, TrackingConfig())
        repository = SessionRepository(
            database = database,
            sessionDao = database.sessionDao(),
            frameDao = database.screenshotFrameDao(),
            fileStore = fileStore,
            ioDispatcher = Dispatchers.Unconfined
        )
    }

    @After
    fun tearDown() {
        database.close()
    }

    @Test
    fun commitAppendFinalizeAndDeleteFrames_keepsDbAndDiskConsistent() = runTest {
        val bitmap = Bitmap.createBitmap(300, 500, Bitmap.Config.ARGB_8888)
        val staged0 = fileStore.saveFrame("sess-1", isCommitted = false, sequenceIndex = 0, bitmap = bitmap)

        val committedPaths = repository.commitProvisionalSession(
            sessionId = "sess-1",
            packageName = "com.example.video",
            appName = "Video",
            startedAtEpochMs = 1_000L,
            lastUpdatedAtEpochMs = 31_000L,
            provisionalFrames = listOf(
                ProvisionalFrameRecord(
                    sequenceIndex = 0,
                    capturedAtEpochMs = 2_000L,
                    relativeOffsetMs = 1_000L,
                    stagedRelativePath = staged0.relativePath,
                    widthPx = staged0.widthPx,
                    heightPx = staged0.heightPx,
                    fileSizeBytes = staged0.fileSizeBytes
                )
            )
        )

        val committed1 = fileStore.saveFrame("sess-1", isCommitted = true, sequenceIndex = 1, bitmap = bitmap)
        bitmap.recycle()

        repository.appendCommittedFrame(
            sessionId = "sess-1",
            sequenceIndex = 1,
            capturedAtEpochMs = 34_000L,
            relativeOffsetMs = 33_000L,
            relativeFilePath = committed1.relativePath,
            widthPx = committed1.widthPx,
            heightPx = committed1.heightPx,
            fileSizeBytes = committed1.fileSizeBytes
        )

        repository.finalizeSession(
            sessionId = "sess-1",
            endedAtEpochMs = 36_000L,
            durationMs = 35_000L,
            frameCount = 2,
            coverFrameRelativePath = committedPaths.first(),
            status = SessionStatus.COMPLETED
        )

        val slideshow = repository.getSessionSlideshow("sess-1")
        assertNotNull(slideshow)
        assertEquals(2, slideshow!!.frames.size)
        assertEquals(SessionStatus.COMPLETED, slideshow.session.status)
        assertTrue(slideshow.frames.all { it.file.exists() })

        val firstFrame = slideshow.frames[0]
        val secondFrame = slideshow.frames[1]
        repository.deleteFrame(firstFrame.frameId)

        assertFalse(firstFrame.file.exists())
        val afterFirstDelete = repository.getSessionSlideshow("sess-1")
        assertNotNull(afterFirstDelete)
        assertEquals(1, afterFirstDelete!!.frames.size)
        assertEquals(secondFrame.file.absolutePath, afterFirstDelete.session.coverFrameFile?.absolutePath)

        repository.deleteFrame(secondFrame.frameId)
        assertNull(repository.getSessionSlideshow("sess-1"))
        assertTrue(repository.observeAllSessions().first().isEmpty())
        assertFalse(File(rootDir, "sessions/sess-1").exists())
    }
}
