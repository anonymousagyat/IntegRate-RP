package com.integrate.core

import android.content.Context
import android.util.Log
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import java.io.File

data class MacroStep(
    val type: String = "tap", // "tap", "swipe", "key", "text"
    val nx: Float? = null,
    val ny: Float? = null,
    val startNx: Float? = null,
    val startNy: Float? = null,
    val endNx: Float? = null,
    val endNy: Float? = null,
    val durationMs: Long = 100L,
    val delayBeforeMs: Long = 300L,
    val key: String? = null,
    val text: String? = null
)

data class SavedMacro(
    val id: String = "",
    val name: String = "",
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
    val steps: List<MacroStep> = emptyList()
)

/**
 * Thread-safe persistent store for phone-resident Touch, Swipe, Navigation,
 * and Text macros saved under Context.filesDir/saved_macros.json.
 */
object MacroStoreManager {

    private const val TAG = "MacroStoreManager"
    private const val FILE_NAME = "saved_macros.json"
    const val DEFAULT_UNIN_MACRO_ID = "macro_default_unin"
    private const val DEFAULT_UNIN_MACRO_TS = 1797497396300L
    const val DEFAULT_IN_MACRO_ID = "macro_default_in"
    private const val DEFAULT_IN_MACRO_TS = 1797608527896L
    private val lock = Any()
    private val gson = Gson()
    private val listType = object : TypeToken<List<SavedMacro>>() {}.type

    val DEFAULT_UNIN_MACRO = SavedMacro(
        id = DEFAULT_UNIN_MACRO_ID,
        name = "Unin",
        createdAt = DEFAULT_UNIN_MACRO_TS,
        updatedAt = DEFAULT_UNIN_MACRO_TS,
        steps = listOf(
            MacroStep(
                type = "tap",
                nx = 0.8202f,
                ny = 0.57f,
                durationMs = 100L,
                delayBeforeMs = 250L
            )
        )
    )

    val DEFAULT_IN_MACRO = SavedMacro(
        id = DEFAULT_IN_MACRO_ID,
        name = "In",
        createdAt = DEFAULT_IN_MACRO_TS,
        updatedAt = DEFAULT_IN_MACRO_TS,
        steps = listOf(
            MacroStep(
                type = "tap",
                nx = 0.8341f,
                ny = 0.5755f,
                durationMs = 100L,
                delayBeforeMs = 250L
            )
        )
    )

    fun ensureDefaultUninMacro(context: Context): List<SavedMacro> = ensureDefaultMacros(context)

    fun ensureDefaultMacros(context: Context): List<SavedMacro> {
        synchronized(lock) {
            val current = readMacrosInternal(context)
            val missing = ArrayList<SavedMacro>(2)
            if (current.none { it.name.trim().equals("Unin", ignoreCase = true) }) {
                missing.add(DEFAULT_UNIN_MACRO)
            }
            if (current.none { it.name.trim().equals("In", ignoreCase = true) }) {
                missing.add(DEFAULT_IN_MACRO)
            }
            if (missing.isEmpty()) return current
            val updated = current + missing
            writeAtomically(context, updated)
            Log.i(TAG, "Seeded default macros (${missing.joinToString { it.name }}) into phone storage")
            return updated
        }
    }

    private fun readMacrosInternal(context: Context): List<SavedMacro> {
        return try {
            val file = File(context.filesDir, FILE_NAME)
            if (!file.exists()) return emptyList()
            val raw = file.readText(Charsets.UTF_8)
            if (raw.isBlank()) return emptyList()
            val parsed: List<SavedMacro>? = gson.fromJson(raw, listType)
            parsed?.filter { it.id.isNotBlank() && it.name.isNotBlank() && it.steps.isNotEmpty() }
                ?: emptyList()
        } catch (e: Exception) {
            Log.w(TAG, "Failed to load saved macros: ${e.message}")
            emptyList()
        }
    }

    fun loadMacros(context: Context): List<SavedMacro> {
        return ensureDefaultUninMacro(context)
    }

    fun getMacro(context: Context, macroId: String): SavedMacro? {
        if (macroId.isBlank()) return null
        return loadMacros(context).firstOrNull { it.id == macroId }
    }

    fun findMacroByName(context: Context, name: String): SavedMacro? {
        val clean = name.trim()
        if (clean.isEmpty()) return null
        return loadMacros(context).firstOrNull { it.name.trim().equals(clean, ignoreCase = true) }
    }

    fun saveMacro(context: Context, macro: SavedMacro): List<SavedMacro> {
        synchronized(lock) {
            val existing = readMacrosInternal(context).filterNot { it.id == macro.id }
            val now = System.currentTimeMillis()
            val normalized = macro.copy(
                id = macro.id.ifBlank { "macro_$now" },
                name = macro.name.trim(),
                createdAt = if (macro.createdAt > 0L) macro.createdAt else now,
                updatedAt = now
            )
            val updated = listOf(normalized) + existing
            writeAtomically(context, updated)
            return updated
        }
    }

    fun deleteMacro(context: Context, macroId: String): List<SavedMacro> {
        synchronized(lock) {
            val updated = loadMacros(context).filterNot { it.id == macroId }
            writeAtomically(context, updated)
            return updated
        }
    }

    private fun writeAtomically(context: Context, macros: List<SavedMacro>) {
        try {
            val targetFile = File(context.filesDir, FILE_NAME)
            val tmpFile = File(context.filesDir, "$FILE_NAME.tmp")
            tmpFile.writeText(gson.toJson(macros), Charsets.UTF_8)
            if (!tmpFile.renameTo(targetFile)) {
                tmpFile.copyTo(targetFile, overwrite = true)
                tmpFile.delete()
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to persist saved macros: ${e.message}")
        }
    }
}
