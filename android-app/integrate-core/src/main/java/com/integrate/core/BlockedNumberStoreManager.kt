package com.integrate.core

import android.content.Context
import android.util.Log
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import java.io.File

data class BlockedNumberEntry(
    val id: String = "",
    val number: String = "",
    val digitsKey: String = "",
    val label: String = "",
    val blockedAt: Long = 0L,
    val blockedCallsCount: Int = 0,
    val lastBlockedAt: Long = 0L
)

/**
 * Thread-safe persistent store for phone-resident blocked numbers saved under
 * Context.filesDir/blocked_numbers.json so CallScreeningService works 24/7 even offline.
 */
object BlockedNumberStoreManager {

    private const val TAG = "BlockedNumberStore"
    private const val FILE_NAME = "blocked_numbers.json"
    private val lock = Any()
    private val gson = Gson()
    private val listType = object : TypeToken<List<BlockedNumberEntry>>() {}.type

    fun normalizeDigits(raw: String?): String {
        return (raw ?: "").replace(Regex("[^0-9]"), "")
    }

    fun numbersMatch(aRaw: String?, bRaw: String?): Boolean {
        val a = normalizeDigits(aRaw)
        val b = normalizeDigits(bRaw)
        if (a.isEmpty() || b.isEmpty()) return false
        if (a == b) return true
        return a.length >= 10 && b.length >= 10 && a.takeLast(10) == b.takeLast(10)
    }

    fun loadAll(context: Context): List<BlockedNumberEntry> {
        synchronized(lock) {
            return try {
                val file = File(context.filesDir, FILE_NAME)
                if (!file.exists()) return emptyList()
                val raw = file.readText(Charsets.UTF_8)
                if (raw.isBlank()) return emptyList()
                val parsed: List<BlockedNumberEntry>? = gson.fromJson(raw, listType)
                parsed?.filter { it.number.isNotBlank() && it.digitsKey.isNotBlank() }
                    ?: emptyList()
            } catch (e: Exception) {
                Log.w(TAG, "Failed to load blocked numbers: ${e.message}")
                emptyList()
            }
        }
    }

    fun matchBlockedEntry(context: Context, rawNumber: String?): BlockedNumberEntry? {
        if (rawNumber.isNullOrBlank()) return null
        return loadAll(context).firstOrNull { numbersMatch(it.digitsKey, rawNumber) || numbersMatch(it.number, rawNumber) }
    }

    fun isBlocked(context: Context, rawNumber: String?): Boolean {
        return matchBlockedEntry(context, rawNumber) != null
    }

    fun blockNumber(context: Context, rawNumber: String, label: String = ""): List<BlockedNumberEntry> {
        synchronized(lock) {
            val trimmed = rawNumber.trim()
            val digits = normalizeDigits(trimmed)
            if (digits.isEmpty()) return loadAll(context)

            val current = loadAll(context)
            val existing = current.firstOrNull { numbersMatch(it.digitsKey, digits) || numbersMatch(it.number, trimmed) }
            val remaining = current.filterNot { numbersMatch(it.digitsKey, digits) || numbersMatch(it.number, trimmed) }
            val now = System.currentTimeMillis()
            val resolvedLabel = label.trim().ifBlank { existing?.label ?: "" }

            val entry = BlockedNumberEntry(
                id = existing?.id?.ifBlank { "blk_$now" } ?: "blk_$now",
                number = trimmed,
                digitsKey = digits,
                label = resolvedLabel,
                blockedAt = if (existing != null && existing.blockedAt > 0L) existing.blockedAt else now,
                blockedCallsCount = existing?.blockedCallsCount ?: 0,
                lastBlockedAt = existing?.lastBlockedAt ?: 0L
            )
            val updated = (listOf(entry) + remaining).sortedByDescending { it.blockedAt }
            writeAtomically(context, updated)
            return updated
        }
    }

    fun unblockNumber(context: Context, rawNumber: String): List<BlockedNumberEntry> {
        synchronized(lock) {
            val trimmed = rawNumber.trim()
            val digits = normalizeDigits(trimmed)
            if (digits.isEmpty() && trimmed.isEmpty()) return loadAll(context)
            val updated = loadAll(context).filterNot {
                numbersMatch(it.digitsKey, digits) || numbersMatch(it.number, trimmed) || it.id == trimmed
            }
            writeAtomically(context, updated)
            return updated
        }
    }

    fun mergeFromSync(context: Context, incoming: List<BlockedNumberEntry>): List<BlockedNumberEntry> {
        synchronized(lock) {
            val merged = loadAll(context).toMutableList()
            for (item in incoming) {
                val digits = normalizeDigits(item.number.ifBlank { item.digitsKey })
                if (digits.isEmpty()) continue
                val alreadyIdx = merged.indexOfFirst { numbersMatch(it.digitsKey, digits) }
                if (alreadyIdx == -1) {
                    merged.add(
                        item.copy(
                            id = item.id.ifBlank { "blk_${item.blockedAt.takeIf { ts -> ts > 0L } ?: System.currentTimeMillis()}" },
                            digitsKey = digits,
                            blockedAt = if (item.blockedAt > 0L) item.blockedAt else System.currentTimeMillis()
                        )
                    )
                }
            }
            val sorted = merged.sortedByDescending { it.blockedAt }
            writeAtomically(context, sorted)
            return sorted
        }
    }

    fun recordBlockedAttempt(context: Context, rawNumber: String): BlockedNumberEntry? {
        synchronized(lock) {
            val current = loadAll(context)
            val idx = current.indexOfFirst { numbersMatch(it.digitsKey, rawNumber) || numbersMatch(it.number, rawNumber) }
            if (idx == -1) return null
            val target = current[idx]
            val now = System.currentTimeMillis()
            val updatedEntry = target.copy(
                blockedCallsCount = target.blockedCallsCount + 1,
                lastBlockedAt = now
            )
            val updatedList = current.toMutableList()
            updatedList[idx] = updatedEntry
            writeAtomically(context, updatedList)
            return updatedEntry
        }
    }

    private fun writeAtomically(context: Context, list: List<BlockedNumberEntry>) {
        try {
            val targetFile = File(context.filesDir, FILE_NAME)
            val tmpFile = File(context.filesDir, "$FILE_NAME.tmp")
            tmpFile.writeText(gson.toJson(list), Charsets.UTF_8)
            if (!tmpFile.renameTo(targetFile)) {
                tmpFile.copyTo(targetFile, overwrite = true)
                tmpFile.delete()
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to persist blocked numbers: ${e.message}")
        }
    }
}
