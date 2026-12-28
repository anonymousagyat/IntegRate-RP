package com.integrate.core

import android.util.Log
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.File
import java.io.RandomAccessFile
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Lightweight, zero-dependency HTTP + RFC-6455 WebSocket listener for port 2019.
 * Replaces embedded Ktor CIO so host apps on any Kotlin/Coroutines version never hit ABI mismatches.
 */
internal class LocalControlServer(
    private val port: Int,
    private val host: String = "0.0.0.0",
    private val onPing: () -> String,
    private val onWake: () -> String,
    private val onHealth: () -> String,
    private val onTelemetry: () -> String,
    private val onAuthorizeWs: (token: String, pin: String) -> Boolean,
    private val onWsConnected: (WsSession) -> Unit,
    private val onWsText: (WsSession, String) -> Unit,
    private val onWsBinary: (WsSession, ByteArray) -> Unit,
    private val onWsDisconnected: (WsSession) -> Unit
) {

    companion object {
        private const val TAG = "LocalControlServer"
        private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        private const val MAX_HEADER_BYTES = 32 * 1024
        private const val MAX_WS_FRAME_BYTES = 32 * 1024 * 1024
        private const val FILE_CHUNK_SIZE = 64 * 1024

        private const val OP_CONTINUATION = 0x0
        private const val OP_TEXT = 0x1
        private const val OP_BINARY = 0x2
        private const val OP_CLOSE = 0x8
        private const val OP_PING = 0x9
        private const val OP_PONG = 0xA
    }

    class WsSession internal constructor(
        private val socket: Socket,
        private val out: BufferedOutputStream
    ) {
        private val writeLock = Any()
        private val closed = AtomicBoolean(false)

        val isOpen: Boolean
            get() = !closed.get() && !socket.isClosed

        fun sendText(text: String): Boolean {
            return sendFrame(OP_TEXT, text.toByteArray(StandardCharsets.UTF_8))
        }

        fun sendBinary(bytes: ByteArray): Boolean {
            return sendFrame(OP_BINARY, bytes)
        }

        internal fun sendPong(payload: ByteArray): Boolean {
            return sendFrame(OP_PONG, payload)
        }

        fun close(code: Int = 1000, reason: String = "") {
            if (!closed.compareAndSet(false, true)) return
            try {
                val reasonBytes = reason.toByteArray(StandardCharsets.UTF_8)
                val body = ByteArray(2 + reasonBytes.size)
                body[0] = ((code shr 8) and 0xFF).toByte()
                body[1] = (code and 0xFF).toByte()
                System.arraycopy(reasonBytes, 0, body, 2, reasonBytes.size)
                writeFrameInternal(OP_CLOSE, body)
            } catch (_: Exception) {
            } finally {
                try {
                    socket.close()
                } catch (_: Exception) {
                }
            }
        }

        private fun sendFrame(opcode: Int, payload: ByteArray): Boolean {
            if (closed.get() || socket.isClosed) return false
            return try {
                writeFrameInternal(opcode, payload)
                true
            } catch (_: Exception) {
                close(1011, "Write failed")
                false
            }
        }

        private fun writeFrameInternal(opcode: Int, payload: ByteArray) {
            synchronized(writeLock) {
                val len = payload.size
                out.write(0x80 or (opcode and 0x0F))
                when {
                    len <= 125 -> out.write(len)
                    len <= 65535 -> {
                        out.write(126)
                        out.write((len shr 8) and 0xFF)
                        out.write(len and 0xFF)
                    }
                    else -> {
                        out.write(127)
                        val longLen = len.toLong()
                        for (shift in 56 downTo 0 step 8) {
                            out.write(((longLen ushr shift) and 0xFF).toInt())
                        }
                    }
                }
                if (len > 0) {
                    out.write(payload)
                }
                out.flush()
            }
        }
    }

    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private var acceptThread: Thread? = null
    private var clientExecutor: ExecutorService? = null
    private val activeSockets = CopyOnWriteArraySet<Socket>()

    fun start() {
        if (!running.compareAndSet(false, true)) return
        try {
            val ss = ServerSocket(port, 50, InetAddress.getByName(host)).apply {
                reuseAddress = true
            }
            serverSocket = ss
            val pool = Executors.newCachedThreadPool { r ->
                Thread(r, "IntegrateLocalHttpWorker").apply { isDaemon = true }
            }
            clientExecutor = pool

            acceptThread = Thread({
                Log.i(TAG, "LocalControlServer listening on $host:$port")
                while (running.get() && !ss.isClosed) {
                    try {
                        val client = ss.accept()
                        activeSockets.add(client)
                        pool.execute {
                            try {
                                handleClient(client)
                            } finally {
                                activeSockets.remove(client)
                                try {
                                    client.close()
                                } catch (_: Exception) {
                                }
                            }
                        }
                    } catch (e: SocketException) {
                        if (running.get()) {
                            Log.w(TAG, "Socket accept notice: ${e.message}")
                        }
                        break
                    } catch (t: Throwable) {
                        if (running.get()) {
                            Log.e(TAG, "Accept error: ${t.message}")
                        }
                    }
                }
            }, "IntegrateLocalHttpAccept").apply {
                isDaemon = true
                start()
            }
        } catch (t: Throwable) {
            running.set(false)
            Log.e(TAG, "Failed to start LocalControlServer on port $port: ${t.message}")
        }
    }

    fun stop() {
        if (!running.compareAndSet(true, false)) return
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
        for (s in activeSockets) {
            try {
                s.close()
            } catch (_: Exception) {
            }
        }
        activeSockets.clear()
        clientExecutor?.shutdownNow()
        clientExecutor = null
        acceptThread = null
    }

    private fun handleClient(socket: Socket) {
        socket.soTimeout = 15_000
        val input = BufferedInputStream(socket.getInputStream(), 16 * 1024)
        val output = BufferedOutputStream(socket.getOutputStream(), 16 * 1024)

        val requestHeader = readHttpHeaderBlock(input) ?: return
        val lines = requestHeader.split("\r\n")
        if (lines.isEmpty()) return

        val requestParts = lines[0].split(' ', limit = 3)
        if (requestParts.size < 2) return
        val method = requestParts[0].uppercase(Locale.ROOT)
        val rawTarget = requestParts[1]

        val headers = HashMap<String, String>(lines.size)
        for (i in 1 until lines.size) {
            val line = lines[i]
            val colon = line.indexOf(':')
            if (colon > 0) {
                val name = line.substring(0, colon).trim().lowercase(Locale.ROOT)
                val value = line.substring(colon + 1).trim()
                headers[name] = value
            }
        }

        val qIdx = rawTarget.indexOf('?')
        val path = if (qIdx >= 0) rawTarget.substring(0, qIdx) else rawTarget
        val query = if (qIdx >= 0) parseQuery(rawTarget.substring(qIdx + 1)) else emptyMap()

        if (method == "OPTIONS") {
            writeResponse(output, 204, "No Content", "text/plain; charset=utf-8", ByteArray(0))
            return
        }

        if (path == "/ws" && headers["upgrade"]?.equals("websocket", ignoreCase = true) == true) {
            handleWebSocketUpgrade(socket, input, output, headers, query)
            return
        }

        if (method != "GET") {
            writeTextResponse(output, 405, "Method Not Allowed", "text/plain; charset=utf-8", "Method not allowed")
            return
        }

        when (path) {
            "/ping" -> writeTextResponse(output, 200, "OK", "application/json; charset=utf-8", onPing())
            "/api/wake" -> writeTextResponse(output, 200, "OK", "application/json; charset=utf-8", onWake())
            "/api/health" -> writeTextResponse(output, 200, "OK", "text/plain; charset=utf-8", onHealth())
            "/api/telemetry" -> writeTextResponse(output, 200, "OK", "application/json; charset=utf-8", onTelemetry())
            "/api/files/download" -> handleFileDownload(output, headers, query)
            else -> writeTextResponse(output, 404, "Not Found", "text/plain; charset=utf-8", "Not found")
        }
    }

    private fun handleFileDownload(
        output: BufferedOutputStream,
        headers: Map<String, String>,
        query: Map<String, String>
    ) {
        val filePath = query["path"]
        if (filePath.isNullOrBlank()) {
            writeTextResponse(output, 400, "Bad Request", "text/plain; charset=utf-8", "Missing path")
            return
        }
        val file = File(filePath)
        if (!file.exists() || !file.isFile) {
            writeTextResponse(output, 404, "Not Found", "text/plain; charset=utf-8", "File not found")
            return
        }

        val totalLen = file.length()
        val rangeHeader = headers["range"]
        if (rangeHeader != null && rangeHeader.startsWith("bytes=", ignoreCase = true) && totalLen > 0L) {
            val spec = rangeHeader.substring(6).split(',')[0].trim()
            val dash = spec.indexOf('-')
            if (dash >= 0) {
                val startStr = spec.substring(0, dash).trim()
                val endStr = spec.substring(dash + 1).trim()
                val parsedRange = parseByteRange(startStr, endStr, totalLen)
                if (parsedRange == null) {
                    val headerText = buildHeaderBlock(
                        status = 416,
                        reason = "Range Not Satisfiable",
                        contentType = "text/plain; charset=utf-8",
                        contentLength = 0L,
                        extraHeaders = mapOf("Content-Range" to "bytes */$totalLen")
                    )
                    output.write(headerText.toByteArray(StandardCharsets.US_ASCII))
                    output.flush()
                    return
                }
                val (start, end) = parsedRange
                val contentLen = (end - start) + 1L
                val headerText = buildHeaderBlock(
                    status = 206,
                    reason = "Partial Content",
                    contentType = "application/octet-stream",
                    contentLength = contentLen,
                    extraHeaders = mapOf(
                        "Accept-Ranges" to "bytes",
                        "Content-Range" to "bytes $start-$end/$totalLen",
                        "Content-Disposition" to "attachment; filename=\"${file.name.replace("\"", "_")}\""
                    )
                )
                output.write(headerText.toByteArray(StandardCharsets.US_ASCII))
                streamFileRange(file, start, contentLen, output)
                output.flush()
                return
            }
        }

        val headerText = buildHeaderBlock(
            status = 200,
            reason = "OK",
            contentType = "application/octet-stream",
            contentLength = totalLen,
            extraHeaders = mapOf(
                "Accept-Ranges" to "bytes",
                "Content-Disposition" to "attachment; filename=\"${file.name.replace("\"", "_")}\""
            )
        )
        output.write(headerText.toByteArray(StandardCharsets.US_ASCII))
        streamFileRange(file, 0L, totalLen, output)
        output.flush()
    }

    private fun parseByteRange(startStr: String, endStr: String, totalLen: Long): Pair<Long, Long>? {
        return try {
            if (startStr.isEmpty()) {
                val suffix = endStr.toLong()
                if (suffix <= 0L) return null
                val start = (totalLen - suffix).coerceAtLeast(0L)
                Pair(start, totalLen - 1L)
            } else {
                val start = startStr.toLong()
                val end = if (endStr.isEmpty()) totalLen - 1L else endStr.toLong().coerceAtMost(totalLen - 1L)
                if (start < 0L || start >= totalLen || end < start) return null
                Pair(start, end)
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun streamFileRange(file: File, offset: Long, length: Long, output: BufferedOutputStream) {
        if (length <= 0L) return
        val buf = ByteArray(FILE_CHUNK_SIZE)
        var remaining = length
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(offset)
            while (remaining > 0L) {
                val toRead = minOf(buf.size.toLong(), remaining).toInt()
                val read = raf.read(buf, 0, toRead)
                if (read <= 0) break
                output.write(buf, 0, read)
                remaining -= read
            }
        }
    }

    private fun handleWebSocketUpgrade(
        socket: Socket,
        input: BufferedInputStream,
        output: BufferedOutputStream,
        headers: Map<String, String>,
        query: Map<String, String>
    ) {
        val key = headers["sec-websocket-key"]
        if (key.isNullOrBlank()) {
            writeTextResponse(output, 400, "Bad Request", "text/plain; charset=utf-8", "Missing Sec-WebSocket-Key")
            return
        }

        val sha1 = MessageDigest.getInstance("SHA-1").digest((key.trim() + WS_GUID).toByteArray(StandardCharsets.US_ASCII))
        val accept = Base64.getEncoder().encodeToString(sha1)
        val upgradeResp = buildString {
            append("HTTP/1.1 101 Switching Protocols\r\n")
            append("Upgrade: websocket\r\n")
            append("Connection: Upgrade\r\n")
            append("Sec-WebSocket-Accept: ").append(accept).append("\r\n")
            append("Access-Control-Allow-Origin: *\r\n\r\n")
        }
        output.write(upgradeResp.toByteArray(StandardCharsets.US_ASCII))
        output.flush()

        val token = query["token"]?.trim() ?: ""
        val pin = query["pin"]?.trim() ?: ""
        val wsSession = WsSession(socket, output)
        if (!onAuthorizeWs(token, pin)) {
            wsSession.close(1008, "Invalid Token or PIN")
            return
        }

        socket.soTimeout = 0
        val dataIn = DataInputStream(input)
        onWsConnected(wsSession)

        var fragmentedOpcode = -1
        var fragmentBuffer: ByteArrayOutputStream? = null

        try {
            while (running.get() && wsSession.isOpen) {
                val b0 = dataIn.readUnsignedByte()
                val b1 = dataIn.readUnsignedByte()
                val fin = (b0 and 0x80) != 0
                val opcode = b0 and 0x0F
                val masked = (b1 and 0x80) != 0
                var len = (b1 and 0x7F).toLong()

                if (len == 126L) {
                    len = dataIn.readUnsignedShort().toLong()
                } else if (len == 127L) {
                    len = dataIn.readLong()
                }

                if (len < 0L || len > MAX_WS_FRAME_BYTES) {
                    wsSession.close(1009, "Frame too large")
                    break
                }

                val maskKey = if (masked) ByteArray(4).also { dataIn.readFully(it) } else null
                val payload = ByteArray(len.toInt())
                if (payload.isNotEmpty()) {
                    dataIn.readFully(payload)
                    if (maskKey != null) {
                        for (i in payload.indices) {
                            payload[i] = (payload[i].toInt() xor maskKey[i and 3].toInt()).toByte()
                        }
                    }
                }

                when (opcode) {
                    OP_CLOSE -> {
                        wsSession.close(1000, "Closed by peer")
                        break
                    }
                    OP_PING -> {
                        wsSession.sendPong(payload)
                    }
                    OP_PONG -> {
                        // Ignore peer pong
                    }
                    OP_TEXT, OP_BINARY -> {
                        if (fin) {
                            dispatchWsMessage(wsSession, opcode, payload)
                        } else {
                            fragmentedOpcode = opcode
                            fragmentBuffer = ByteArrayOutputStream(payload.size).apply { write(payload) }
                        }
                    }
                    OP_CONTINUATION -> {
                        val buf = fragmentBuffer ?: continue
                        if (buf.size() + payload.size > MAX_WS_FRAME_BYTES) {
                            wsSession.close(1009, "Message too large")
                            break
                        }
                        buf.write(payload)
                        if (fin && fragmentedOpcode != -1) {
                            val full = buf.toByteArray()
                            val op = fragmentedOpcode
                            fragmentedOpcode = -1
                            fragmentBuffer = null
                            dispatchWsMessage(wsSession, op, full)
                        }
                    }
                }
            }
        } catch (_: EOFException) {
        } catch (_: SocketException) {
        } catch (t: Throwable) {
            Log.w(TAG, "WebSocket loop closed: ${t.message}")
        } finally {
            wsSession.close(1000, "Session ended")
            onWsDisconnected(wsSession)
        }
    }

    private fun dispatchWsMessage(session: WsSession, opcode: Int, payload: ByteArray) {
        if (opcode == OP_TEXT) {
            onWsText(session, String(payload, StandardCharsets.UTF_8))
        } else if (opcode == OP_BINARY) {
            onWsBinary(session, payload)
        }
    }

    private fun readHttpHeaderBlock(input: BufferedInputStream): String? {
        val out = ByteArrayOutputStream(1024)
        var state = 0
        while (out.size() < MAX_HEADER_BYTES) {
            val b = input.read()
            if (b == -1) return null
            out.write(b)
            state = when (state) {
                0 -> if (b == '\r'.code) 1 else 0
                1 -> if (b == '\n'.code) 2 else if (b == '\r'.code) 1 else 0
                2 -> if (b == '\r'.code) 3 else 0
                3 -> if (b == '\n'.code) return String(out.toByteArray(), StandardCharsets.US_ASCII) else 0
                else -> 0
            }
        }
        return null
    }

    private fun parseQuery(rawQuery: String): Map<String, String> {
        if (rawQuery.isBlank()) return emptyMap()
        val result = LinkedHashMap<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val key = decodeQueryComponent(if (eq >= 0) pair.substring(0, eq) else pair)
            val value = if (eq >= 0) decodeQueryComponent(pair.substring(eq + 1)) else ""
            if (key.isNotEmpty()) {
                result[key] = value
            }
        }
        return result
    }

    private fun decodeQueryComponent(raw: String): String {
        return try {
            URLDecoder.decode(raw, StandardCharsets.UTF_8.name())
        } catch (_: Exception) {
            raw
        }
    }

    private fun writeTextResponse(
        output: BufferedOutputStream,
        status: Int,
        reason: String,
        contentType: String,
        body: String
    ) {
        writeResponse(output, status, reason, contentType, body.toByteArray(StandardCharsets.UTF_8))
    }

    private fun writeResponse(
        output: BufferedOutputStream,
        status: Int,
        reason: String,
        contentType: String,
        body: ByteArray
    ) {
        val headers = buildHeaderBlock(status, reason, contentType, body.size.toLong())
        output.write(headers.toByteArray(StandardCharsets.US_ASCII))
        if (body.isNotEmpty()) {
            output.write(body)
        }
        output.flush()
    }

    private fun buildHeaderBlock(
        status: Int,
        reason: String,
        contentType: String,
        contentLength: Long,
        extraHeaders: Map<String, String> = emptyMap()
    ): String {
        return buildString {
            append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
            append("Content-Type: ").append(contentType).append("\r\n")
            append("Content-Length: ").append(contentLength).append("\r\n")
            append("Access-Control-Allow-Origin: *\r\n")
            append("Access-Control-Allow-Headers: *\r\n")
            append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n")
            append("Connection: close\r\n")
            for ((k, v) in extraHeaders) {
                append(k).append(": ").append(v).append("\r\n")
            }
            append("\r\n")
        }
    }
}
