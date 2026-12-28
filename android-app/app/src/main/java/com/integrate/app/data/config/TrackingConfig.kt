package com.integrate.app.data.config

data class TrackingConfig(
    val minSessionDurationMs: Long = 30_000L,
    val captureIntervalMs: Long = 2_500L,
    val initialCaptureDelayMs: Long = 1_000L,
    val systemOverlayGracePeriodMs: Long = 3_000L,
    val maxImageWidthPx: Int = 1080,
    val webpQuality: Int = 75,
    val defaultSlideshowFrameDurationMs: Long = 1_500L
)
