package com.integrate.core

import android.os.Build
import android.os.Environment
import java.io.File

data class FileItemDto(
    val name: String,
    val path: String,
    val is_dir: Boolean,
    val size: Long,
    val modified: Long
)

data class DirectoryListResult(
    val path: String,
    val files: List<FileItemDto>,
    val allFilesAccess: Boolean
)

object FileServerManager {

    fun hasAllFilesAccess(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            true
        }
    }

    fun listDirectory(requestedPath: String?): DirectoryListResult {
        val targetPath = if (requestedPath.isNullOrBlank()) {
            "/storage/emulated/0"
        } else {
            requestedPath
        }

        val allFilesAccess = hasAllFilesAccess()

        val dir = File(targetPath)
        if (!dir.exists() || !dir.isDirectory) {
            return DirectoryListResult(targetPath, emptyList(), allFilesAccess)
        }

        val files = dir.listFiles() ?: return DirectoryListResult(targetPath, emptyList(), allFilesAccess)

        val list = files.map { file ->
            FileItemDto(
                name = file.name,
                path = file.absolutePath,
                is_dir = file.isDirectory,
                size = if (file.isFile) file.length() else 0L,
                modified = file.lastModified()
            )
        }.sortedWith(compareBy({ !it.is_dir }, { it.name.lowercase() }))

        return DirectoryListResult(targetPath, list, allFilesAccess)
    }

    fun copyFileOrDir(srcPath: String, destDirPath: String): Boolean {
        val src = File(srcPath)
        if (!src.exists()) return false
        val destDir = File(destDirPath)
        if (!destDir.exists()) destDir.mkdirs()
        val dest = File(destDir, src.name)
        return try {
            if (src.isDirectory) {
                src.copyRecursively(dest, overwrite = true)
            } else {
                src.copyTo(dest, overwrite = true)
                true
            }
        } catch (e: Exception) {
            e.printStackTrace()
            false
        }
    }

    fun moveFileOrDir(srcPath: String, destDirPath: String): Boolean {
        val src = File(srcPath)
        if (!src.exists()) return false
        val destDir = File(destDirPath)
        if (!destDir.exists()) destDir.mkdirs()
        val dest = File(destDir, src.name)
        if (src.renameTo(dest)) return true
        return try {
            if (src.isDirectory) {
                if (src.copyRecursively(dest, overwrite = true)) {
                    src.deleteRecursively()
                } else false
            } else {
                src.copyTo(dest, overwrite = true)
                src.delete()
            }
        } catch (e: Exception) {
            e.printStackTrace()
            false
        }
    }

    fun deleteFileOrDir(path: String): Boolean {
        val target = File(path)
        if (!target.exists()) return true
        return try {
            if (target.isDirectory) target.deleteRecursively() else target.delete()
        } catch (e: Exception) {
            e.printStackTrace()
            false
        }
    }

    fun renameFileOrDir(path: String, newName: String): Boolean {
        val target = File(path)
        if (!target.exists()) return false
        val parent = target.parentFile ?: return false
        val dest = File(parent, newName)
        return try {
            target.renameTo(dest)
        } catch (e: Exception) {
            e.printStackTrace()
            false
        }
    }
}
