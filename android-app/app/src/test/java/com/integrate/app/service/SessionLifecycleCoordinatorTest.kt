package com.integrate.app.service

import android.app.Application
import android.graphics.Bitmap
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.integrate.app.data.config.TrackingConfig
import com.integrate.app.data.db.TrackDatabase
import com.integrate.app.data.repository.SessionRepository
import com.integrate.app.data.storage.InternalSessionFileStore
import com.integrate.app.domain.model.SessionStatus
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.After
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

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class SessionLifecycleCoordinatorTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private lateinit var database: TrackDatabase
    private lateinit var fileStore: InternalSessionFileStore
    private lateinit var repository: SessionRepository
    private lateinit var rootDir: File

    private val config = TrackingConfig(
        minSessionDurationMs = 30_000L,
        captureIntervalMs = 2_500L,
        initialCaptureDelayMs = 1_000L,
        systemOverlayGracePeriodMs = 3_000L
    )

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
        fileStore = InternalSessionFileStore(rootDir, config)
    }

    @After
    fun tearDown() {
        database.close()
    }

    private fun TestScope.createCoordinator(
        trackedPackages: MutableSet<String>
    ): SessionLifecycleCoordinator {
        val dispatcher = StandardTestDispatcher(testScheduler)
        repository = SessionRepository(
            database = database,
            sessionDao = database.sessionDao(),
            frameDao = database.screenshotFrameDao(),
            fileStore = fileStore,
            ioDispatcher = dispatcher
        )
        val timeProvider = object : TimeProvider {
            override fun nowMs(): Long = 1_700_000_000_000L + testScheduler.currentTime
            override fun elapsedRealtimeMs(): Long = testScheduler.currentTime
        }
        lateinit var coordinator: SessionLifecycleCoordinator
        coordinator = SessionLifecycleCoordinator(
            scope = this,
            ioDispatcher = dispatcher,
            config = config,
            timeProvider = timeProvider,
            fileStore = fileStore,
            sessionRepository = repository,
            trackedPackagesProvider = { trackedPackages },
            appNameResolver = { pkg -> pkg.substringAfterLast('.') },
            captureRequester = { sessionId ->
                val bmp = Bitmap.createBitmap(120, 200, Bitmap.Config.ARGB_8888)
                launch {
                    coordinator.onBitmapCaptured(sessionId, bmp, timeProvider.nowMs())
                }
            },
            ownPackageName = "com.integraterp.com"
        )
        return coordinator
    }

    @Test
    fun shortOpenUnder30Seconds_isDiscardedWithNoSessionSaved() = runTest {
        val tracked = mutableSetOf("com.example.game")
        val coordinator = createCoordinator(tracked)

        coordinator.onForegroundAppChanged("com.example.game")
        advanceTimeBy(15_000L)
        runCurrent()

        coordinator.onForegroundAppChanged("com.android.launcher")
        runCurrent()

        val sessions = repository.observeAllSessions().first()
        assertTrue(sessions.isEmpty())
        val stagingFiles = File(rootDir, "sessions_staging").listFiles().orEmpty()
        assertTrue(stagingFiles.isEmpty())
        val committedFiles = File(rootDir, "sessions").listFiles().orEmpty()
        assertTrue(committedFiles.isEmpty())
    }

    @Test
    fun sustainedUseOver30Seconds_promotesAndFinalizesSessionWithFrames() = runTest {
        val tracked = mutableSetOf("com.example.youtube")
        val coordinator = createCoordinator(tracked)

        coordinator.onForegroundAppChanged("com.example.youtube")
        advanceTimeBy(36_000L)
        runCurrent()

        assertTrue(coordinator.isCommittedSessionActive())

        coordinator.onForegroundAppChanged("com.android.launcher")
        runCurrent()

        val sessions = repository.observeAllSessions().first()
        assertEquals(1, sessions.size)
        val saved = sessions.first()
        assertEquals("com.example.youtube", saved.packageName)
        assertEquals(SessionStatus.COMPLETED, saved.status)
        assertEquals(36_000L, saved.durationMs)
        assertTrue(saved.frameCount >= 12)

        val slideshow = repository.getSessionSlideshow(saved.sessionId)!!
        assertEquals(saved.frameCount, slideshow.frames.size)
        assertTrue(slideshow.frames.all { it.file.exists() })
        assertTrue(File(rootDir, "sessions_staging").listFiles().isNullOrEmpty())
    }

    @Test
    fun briefSystemOverlayUnderGracePeriod_keepsSameSessionAlive() = runTest {
        val tracked = mutableSetOf("com.example.browser")
        val coordinator = createCoordinator(tracked)

        coordinator.onForegroundAppChanged("com.example.browser")
        advanceTimeBy(12_000L)
        runCurrent()
        val initialSessionId = coordinator.currentSessionId()

        coordinator.onTransientSystemOverlay()
        advanceTimeBy(1_500L)
        runCurrent()

        coordinator.onForegroundAppChanged("com.example.browser")
        assertEquals(initialSessionId, coordinator.currentSessionId())

        advanceTimeBy(20_000L)
        runCurrent()

        coordinator.onScreenOff()
        runCurrent()

        val sessions = repository.observeAllSessions().first()
        assertEquals(1, sessions.size)
        assertEquals(initialSessionId, sessions.first().sessionId)
    }

    @Test
    fun longSystemOverlayPastGracePeriod_endsShortSessionAsDiscarded() = runTest {
        val tracked = mutableSetOf("com.example.browser")
        val coordinator = createCoordinator(tracked)

        coordinator.onForegroundAppChanged("com.example.browser")
        advanceTimeBy(8_000L)
        runCurrent()

        coordinator.onTransientSystemOverlay()
        advanceTimeBy(3_500L)
        runCurrent()

        assertEquals(null, coordinator.currentSessionId())
        assertTrue(repository.observeAllSessions().first().isEmpty())
    }

    @Test
    fun lateBitmapAfterDiscard_isIgnoredSafely() = runTest {
        val tracked = mutableSetOf("com.example.chat")
        val coordinator = createCoordinator(tracked)

        coordinator.onForegroundAppChanged("com.example.chat")
        val oldSessionId = coordinator.currentSessionId()!!
        advanceTimeBy(5_000L)
        runCurrent()

        coordinator.onForegroundAppChanged("com.android.launcher")
        runCurrent()

        val lateBitmap = Bitmap.createBitmap(100, 100, Bitmap.Config.ARGB_8888)
        coordinator.onBitmapCaptured(oldSessionId, lateBitmap, 999_999L)
        runCurrent()

        assertTrue(lateBitmap.isRecycled)
        assertFalse(File(rootDir, "sessions_staging/$oldSessionId").exists())
        assertFalse(File(rootDir, "sessions/$oldSessionId").exists())
    }

    @Test
    fun switchingBetweenTwoTrackedApps_finalizesFirstAndDiscardsShortSecond() = runTest {
        val tracked = mutableSetOf("com.example.first", "com.example.second")
        val coordinator = createCoordinator(tracked)

        coordinator.onForegroundAppChanged("com.example.first")
        advanceTimeBy(35_000L)
        runCurrent()

        coordinator.onForegroundAppChanged("com.example.second")
        advanceTimeBy(10_000L)
        runCurrent()

        coordinator.onForegroundAppChanged("com.integraterp.com")
        runCurrent()

        val sessions = repository.observeAllSessions().first()
        assertEquals(1, sessions.size)
        assertEquals("com.example.first", sessions.first().packageName)
    }

    @Test
    fun foregroundWindowResolver_ignoresImeAndDetectsOverlay() {
        val imeSet = setOf("com.google.android.inputmethod.latin")

        assertEquals(
            WindowResolution.Ignore,
            ForegroundWindowResolver.resolve(
                eventPackageName = "com.google.android.inputmethod.latin",
                topAppWindowPackage = "com.example.chat",
                isSystemOverlayCovering = false,
                imePackages = imeSet,
                ownPackageName = "com.integraterp.com"
            )
        )

        assertEquals(
            WindowResolution.TransientOverlay,
            ForegroundWindowResolver.resolve(
                eventPackageName = "com.android.systemui",
                topAppWindowPackage = "com.example.chat",
                isSystemOverlayCovering = true,
                imePackages = imeSet,
                ownPackageName = "com.integraterp.com"
            )
        )
    }

    @Test
    fun passiveStatusBarAndNavBarAtHigherLayers_doNotTriggerOverlay() {
        val windowsWithPassiveBars = listOf(
            ObservedWindow(
                packageName = "com.example.youtube",
                isApplicationWindow = true,
                isSystemWindow = false,
                isFocused = true,
                isActive = true,
                layer = 1
            ),
            ObservedWindow(
                packageName = "com.android.systemui",
                isApplicationWindow = false,
                isSystemWindow = true,
                isFocused = false,
                isActive = false,
                layer = 20
            ),
            ObservedWindow(
                packageName = "com.android.systemui",
                isApplicationWindow = false,
                isSystemWindow = true,
                isFocused = false,
                isActive = false,
                layer = 21
            )
        )

        val snapshot = ForegroundWindowResolver.snapshotFromWindows(
            windows = windowsWithPassiveBars,
            rootInActiveWindowPackage = "com.example.youtube",
            imePackages = emptySet()
        )
        assertEquals("com.example.youtube", snapshot.topAppPackage)
        assertFalse(snapshot.isSystemOverlayCovering)

        val windowsWithNotificationShade = listOf(
            ObservedWindow(
                packageName = "com.example.youtube",
                isApplicationWindow = true,
                isSystemWindow = false,
                isFocused = false,
                isActive = false,
                layer = 1
            ),
            ObservedWindow(
                packageName = "com.android.systemui",
                isApplicationWindow = false,
                isSystemWindow = true,
                isFocused = true,
                isActive = true,
                layer = 25
            )
        )
        val shadeSnapshot = ForegroundWindowResolver.snapshotFromWindows(
            windows = windowsWithNotificationShade,
            rootInActiveWindowPackage = "com.android.systemui",
            imePackages = emptySet()
        )
        assertTrue(shadeSnapshot.isSystemOverlayCovering)
    }
}
