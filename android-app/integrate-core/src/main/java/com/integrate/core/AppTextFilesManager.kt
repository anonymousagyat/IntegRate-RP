package com.integrate.core

import android.content.Context
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.nio.charset.StandardCharsets

/**
 * Lists and safely reads UTF-8 `.txt` files stored inside the integrated host application's
 * own internal/external data directories (filesDir, dataDir, externalFilesDir).
 */
object AppTextFilesManager {
    private const val MAX_SCAN_DEPTH = 6
    private const val MAX_SCAN_FILES = 500
    private const val MAX_READ_BYTES = 2 * 1024 * 1024

    private val SKIPPED_DATA_SUBDIRS = setOf(
        "cache",
        "code_cache",
        "app_webview",
        "no_backup",
        "lib",
        "shared_prefs",
        "databases"
    )

    private data class RootEntry(
        val label: String,
        val canonicalDir: File
    )

    private fun allowedRoots(context: Context): List<RootEntry> {
        val out = ArrayList<RootEntry>()
        val seen = HashSet<String>()

        fun addRoot(label: String, dir: File?) {
            if (dir == null) return
            val canonical = runCatching { dir.canonicalFile }.getOrNull() ?: return
            if (!canonical.exists() || !canonical.isDirectory) return
            if (seen.add(canonical.path)) {
                out.add(RootEntry(label, canonical))
            }
        }

        addRoot("files", context.filesDir)
        addRoot("ext", context.getExternalFilesDir(null))
        addRoot("data", context.dataDir)
        return out
    }

    private fun isInsideRoot(canonicalTarget: String, canonicalRoot: String): Boolean {
        if (canonicalTarget == canonicalRoot) return true
        val prefix = if (canonicalRoot.endsWith(File.separator)) {
            canonicalRoot
        } else {
            canonicalRoot + File.separator
        }
        return canonicalTarget.startsWith(prefix)
    }

    fun listTextFiles(context: Context): List<Map<String, Any>> {
        val roots = allowedRoots(context)
        val seenPaths = HashSet<String>()
        val collected = ArrayList<Pair<Long, Map<String, Any>>>()

        fun walk(dir: File, root: RootEntry, isDataRoot: Boolean, depth: Int) {
            if (depth > MAX_SCAN_DEPTH || collected.size >= MAX_SCAN_FILES) return
            val children = dir.listFiles() ?: return
            for (child in children) {
                if (collected.size >= MAX_SCAN_FILES) break
                val name = child.name
                if (child.isDirectory) {
                    if (isDataRoot && depth == 0 && SKIPPED_DATA_SUBDIRS.contains(name.lowercase())) {
                        continue
                    }
                    walk(child, root, isDataRoot, depth + 1)
                } else if (child.isFile) {
                    if (!name.endsWith(".txt", ignoreCase = true)) continue
                    val canonicalPath = runCatching { child.canonicalPath }.getOrNull() ?: continue
                    if (!seenPaths.add(canonicalPath)) continue

                    val relFromRoot = canonicalPath
                        .removePrefix(root.canonicalDir.path)
                        .trimStart(File.separatorChar, '/')
                        .replace('\\', '/')
                    val relLabel = if (relFromRoot.isNotEmpty()) "${root.label}/$relFromRoot" else "${root.label}/$name"
                    val lastMod = child.lastModified()

                    val row = mapOf<String, Any>(
                        "name" to name,
                        "relativePath" to relLabel,
                        "path" to canonicalPath,
                        "sizeBytes" to child.length(),
                        "lastModifiedMs" to lastMod,
                        "ext" to "txt"
                    )
                    collected.add(Pair(lastMod, row))
                }
            }
        }

        for (root in roots) {
            walk(root.canonicalDir, root, isDataRoot = (root.label == "data"), depth = 0)
        }

        collected.sortWith(
            compareByDescending<Pair<Long, Map<String, Any>>> { it.first }
                .thenBy { (it.second["name"] as? String ?: "").lowercase() }
        )
        return collected.map { it.second }
    }

    fun readTextFile(context: Context, requestedPath: String): Map<String, Any> {
        if (requestedPath.isBlank()) {
            return mapOf(
                "success" to false,
                "path" to "",
                "name" to "",
                "error" to "Missing file path"
            )
        }

        val canonicalTarget = runCatching { File(requestedPath).canonicalFile }.getOrNull()
        if (canonicalTarget == null || !canonicalTarget.exists() || !canonicalTarget.isFile) {
            return mapOf(
                "success" to false,
                "path" to requestedPath,
                "name" to File(requestedPath).name,
                "error" to "File not found"
            )
        }

        val roots = allowedRoots(context)
        val allowed = roots.any { isInsideRoot(canonicalTarget.path, it.canonicalDir.path) }
        if (!allowed) {
            return mapOf(
                "success" to false,
                "path" to requestedPath,
                "name" to canonicalTarget.name,
                "error" to "Path outside application data directory"
            )
        }

        return try {
            val totalLen = canonicalTarget.length()
            val truncated = totalLen > MAX_READ_BYTES.toLong()
            val bufferOut = ByteArrayOutputStream()
            val chunk = ByteArray(8192)
            var totalRead = 0
            FileInputStream(canonicalTarget).use { fis ->
                while (totalRead < MAX_READ_BYTES) {
                    val toRead = minOf(chunk.size, MAX_READ_BYTES - totalRead)
                    val n = fis.read(chunk, 0, toRead)
                    if (n <= 0) break
                    bufferOut.write(chunk, 0, n)
                    totalRead += n
                }
            }
            val rawText = String(bufferOut.toByteArray(), StandardCharsets.UTF_8)
                .replace("\r\n", "\n")

            mapOf(
                "success" to true,
                "path" to canonicalTarget.path,
                "name" to canonicalTarget.name,
                "sizeBytes" to totalLen,
                "lastModifiedMs" to canonicalTarget.lastModified(),
                "content" to rawText,
                "truncated" to truncated
            )
        } catch (e: Exception) {
            mapOf(
                "success" to false,
                "path" to canonicalTarget.path,
                "name" to canonicalTarget.name,
                "error" to (e.message ?: "Failed to read file")
            )
        }
    }
}
