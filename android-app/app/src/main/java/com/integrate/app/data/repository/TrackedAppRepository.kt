package com.integrate.app.data.repository

import com.integrate.app.data.db.TrackedAppDao
import com.integrate.app.data.db.TrackedAppEntity
import com.integrate.app.domain.model.TrackedApp
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

class TrackedAppRepository(
    private val trackedAppDao: TrackedAppDao,
    scope: CoroutineScope,
    private val ownPackageName: String,
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) {
    private val initialLoad = CompletableDeferred<Unit>()
    private val _trackedPackageNames = MutableStateFlow<Set<String>>(emptySet())
    val trackedPackageNames: StateFlow<Set<String>> = _trackedPackageNames.asStateFlow()

    init {
        scope.launch {
            runCatching {
                trackedAppDao.getEnabledPackagesOnce()
                    .filterTo(mutableSetOf()) { it != ownPackageName }
            }.onSuccess { initial ->
                _trackedPackageNames.value = initial
            }
            initialLoad.complete(Unit)

            trackedAppDao.observeEnabledPackages().collect { packages ->
                _trackedPackageNames.value = packages.filterTo(mutableSetOf()) { it != ownPackageName }
            }
        }
    }

    suspend fun awaitTrackedPackageNames(): Set<String> {
        initialLoad.await()
        return _trackedPackageNames.value
    }

    fun observeTrackedApps(): Flow<List<TrackedApp>> {
        return trackedAppDao.observeAll().map { entities ->
            entities
                .filter { it.packageName != ownPackageName }
                .map { it.toDomain() }
        }
    }

    suspend fun setAppTracked(
        packageName: String,
        displayName: String,
        tracked: Boolean
    ) {
        if (packageName == ownPackageName) return
        initialLoad.await()
        val existing = trackedAppDao.getByPackage(packageName)
        if (existing == null) {
            if (!tracked) return
            trackedAppDao.upsert(
                TrackedAppEntity(
                    packageName = packageName,
                    displayName = displayName,
                    isEnabled = true,
                    addedAtEpochMs = clockMs()
                )
            )
        } else {
            trackedAppDao.upsert(
                existing.copy(
                    displayName = displayName,
                    isEnabled = tracked
                )
            )
        }

        _trackedPackageNames.update { current ->
            if (tracked) current + packageName else current - packageName
        }
    }

    suspend fun getDisplayName(packageName: String): String? {
        return trackedAppDao.getByPackage(packageName)?.displayName
    }

    fun isPackageTracked(packageName: String): Boolean {
        return packageName != ownPackageName && _trackedPackageNames.value.contains(packageName)
    }

    private fun TrackedAppEntity.toDomain(): TrackedApp {
        return TrackedApp(
            packageName = packageName,
            displayName = displayName,
            isEnabled = isEnabled,
            addedAtEpochMs = addedAtEpochMs
        )
    }
}
