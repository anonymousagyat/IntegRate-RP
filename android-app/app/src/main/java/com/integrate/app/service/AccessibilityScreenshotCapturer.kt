package com.integrate.app.service

import android.accessibilityservice.AccessibilityService
import android.graphics.Bitmap
import android.os.Build
import android.view.Display
import androidx.annotation.RequiresApi
import java.util.concurrent.Executor

sealed interface ScreenshotCaptureResult {
    data class Success(val bitmap: Bitmap) : ScreenshotCaptureResult
    data class Failure(val errorCode: Int) : ScreenshotCaptureResult
}

class AccessibilityScreenshotCapturer(
    private val service: AccessibilityService,
    private val executor: Executor
) {
    fun capture(onResult: (ScreenshotCaptureResult) -> Unit) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            onResult(ScreenshotCaptureResult.Failure(-1))
            return
        }
        captureApi30(onResult)
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private fun captureApi30(onResult: (ScreenshotCaptureResult) -> Unit) {
        runCatching {
            service.takeScreenshot(
                Display.DEFAULT_DISPLAY,
                executor,
                object : AccessibilityService.TakeScreenshotCallback {
                    override fun onSuccess(screenshot: AccessibilityService.ScreenshotResult) {
                        val hardwareBuffer = screenshot.hardwareBuffer
                        var hardwareBitmap: Bitmap? = null
                        try {
                            hardwareBitmap = Bitmap.wrapHardwareBuffer(
                                hardwareBuffer,
                                screenshot.colorSpace
                            )
                            val softwareBitmap = hardwareBitmap?.copy(Bitmap.Config.ARGB_8888, false)
                            if (softwareBitmap != null) {
                                onResult(ScreenshotCaptureResult.Success(softwareBitmap))
                            } else {
                                onResult(
                                    ScreenshotCaptureResult.Failure(
                                        AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR
                                    )
                                )
                            }
                        } catch (_: Throwable) {
                            onResult(
                                ScreenshotCaptureResult.Failure(
                                    AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR
                                )
                            )
                        } finally {
                            hardwareBitmap?.recycle()
                            runCatching { hardwareBuffer.close() }
                        }
                    }

                    override fun onFailure(errorCode: Int) {
                        onResult(ScreenshotCaptureResult.Failure(errorCode))
                    }
                }
            )
        }.onFailure {
            onResult(
                ScreenshotCaptureResult.Failure(
                    AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR
                )
            )
        }
    }
}
