package com.integrate.app.service

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

data class MonitorDiagnosticsState(
    val lastForegroundPackage: String? = null,
    val statusDetail: String? = null
)

object MonitoringDiagnostics {
    private val _state = MutableStateFlow(MonitorDiagnosticsState())
    val state: StateFlow<MonitorDiagnosticsState> = _state.asStateFlow()

    fun setLastForegroundPackage(packageName: String) {
        _state.update { it.copy(lastForegroundPackage = packageName) }
    }

    fun setStatusDetail(detail: String?) {
        _state.update { it.copy(statusDetail = detail) }
    }
}
