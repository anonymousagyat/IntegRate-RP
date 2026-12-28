package com.integrate.core

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.os.Build
import android.util.Base64
import android.util.Log
import java.io.ByteArrayOutputStream
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

/**
 * Queries installed Android packages, install timestamps, and lazily encodes
 * lightweight cached PNG icons for remote Applications management.
 */
object InstalledAppsManager {

    private const val TAG = "InstalledAppsManager"
    private const val ICON_SIZE_PX = 72
    private const val MAX_ICON_CACHE = 400
    private val iconCache = ConcurrentHashMap<String, String>()

    fun queryInstalledApps(context: Context): List<Map<String, Any>> {
        val pm = context.packageManager
        val packages: List<PackageInfo> = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getInstalledPackages(PackageManager.PackageInfoFlags.of(0L))
            } else {
                @Suppress("DEPRECATION")
                pm.getInstalledPackages(0)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed querying installed packages: ${e.message}")
            return emptyList()
        }

        val result = ArrayList<Map<String, Any>>(packages.size)
        for (pkgInfo in packages) {
            val appInfo = pkgInfo.applicationInfo ?: continue
            val pkgName = pkgInfo.packageName ?: continue
            val label = try {
                appInfo.loadLabel(pm)?.toString()?.trim().takeUnless { it.isNullOrBlank() } ?: pkgName
            } catch (_: Exception) {
                pkgName
            }
            val isSystem = (appInfo.flags and ApplicationInfo.FLAG_SYSTEM) != 0 ||
                (appInfo.flags and ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0

            result.add(
                mapOf(
                    "pkg" to pkgName,
                    "name" to label,
                    "version" to (pkgInfo.versionName ?: ""),
                    "installedTs" to pkgInfo.firstInstallTime,
                    "updatedTs" to pkgInfo.lastUpdateTime,
                    "isSystem" to isSystem
                )
            )
        }

        result.sortWith(compareBy { (it["name"] as String).lowercase(Locale.ROOT) })
        return result
    }

    fun getAppIconsBatch(context: Context, packageNames: List<String>): Map<String, String> {
        val pm = context.packageManager
        val out = LinkedHashMap<String, String>(packageNames.size)
        for (pkg in packageNames) {
            val cleanPkg = pkg.trim()
            if (cleanPkg.isEmpty()) continue
            val cached = iconCache[cleanPkg]
            if (cached != null) {
                out[cleanPkg] = cached
                continue
            }
            val encoded = encodeAppIconDataUri(pm, cleanPkg)
            if (encoded != null) {
                if (iconCache.size >= MAX_ICON_CACHE) {
                    iconCache.clear()
                }
                iconCache[cleanPkg] = encoded
                out[cleanPkg] = encoded
            }
        }
        return out
    }

    fun invalidatePackage(packageName: String?) {
        if (!packageName.isNullOrBlank()) {
            iconCache.remove(packageName.trim())
        }
    }

    private fun encodeAppIconDataUri(pm: PackageManager, packageName: String): String? {
        return try {
            val drawable = pm.getApplicationIcon(packageName)
            val srcBitmap = (drawable as? BitmapDrawable)?.bitmap
            val bitmap = drawableToScaledBitmap(drawable, ICON_SIZE_PX)
            val stream = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.PNG, 90, stream)
            if (bitmap !== srcBitmap) {
                bitmap.recycle()
            }
            val b64 = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
            "data:image/png;base64,$b64"
        } catch (_: Exception) {
            null
        }
    }

    private fun drawableToScaledBitmap(drawable: Drawable, sizePx: Int): Bitmap {
        if (drawable is BitmapDrawable && drawable.bitmap != null && !drawable.bitmap.isRecycled) {
            return Bitmap.createScaledBitmap(drawable.bitmap, sizePx, sizePx, true)
        }
        val bitmap = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        drawable.setBounds(0, 0, sizePx, sizePx)
        drawable.draw(canvas)
        return bitmap
    }
}
