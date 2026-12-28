package com.integrate.app.service

import android.os.SystemClock

interface TimeProvider {
    fun nowMs(): Long
    fun elapsedRealtimeMs(): Long
}

object SystemTimeProvider : TimeProvider {
    override fun nowMs(): Long = System.currentTimeMillis()
    override fun elapsedRealtimeMs(): Long = SystemClock.elapsedRealtime()
}
