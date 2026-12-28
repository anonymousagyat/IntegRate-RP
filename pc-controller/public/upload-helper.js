// Shared reliable PC -> Phone WebSocket file upload engine with sliding-window phone ACKs,
// explicit chunk indexing/offsets, SHA-256 verification, and disconnect/stall protection.
(function (root) {
    'use strict';

    const DEFAULT_CHUNK_SIZE = 32768; // 32 KB
    const DEFAULT_WINDOW_CHUNKS = 8;  // 256 KB max unacknowledged chunks in flight
    const MAX_WS_BUFFERED_BYTES = 262144; // 256 KB browser socket backpressure cap
    const DEFAULT_START_TIMEOUT_MS = 12000;
    const DEFAULT_INACTIVITY_TIMEOUT_MS = 18000;

    const activeUploads = new Map(); // uploadId -> upload state

    function delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function uint8ToBase64(bytes) {
        if (typeof Buffer !== 'undefined' && typeof btoa !== 'function') {
            return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
        }
        const SLICE = 8192;
        const parts = [];
        for (let i = 0; i < bytes.length; i += SLICE) {
            const sub = bytes.subarray(i, Math.min(i + SLICE, bytes.length));
            parts.push(String.fromCharCode.apply(null, sub));
        }
        return btoa(parts.join(''));
    }

    async function computeFileSha256(file) {
        try {
            if (!file || typeof crypto === 'undefined' || !crypto.subtle || typeof file.arrayBuffer !== 'function') {
                return null;
            }
            const buf = await file.arrayBuffer();
            const digest = await crypto.subtle.digest('SHA-256', buf);
            return Array.from(new Uint8Array(digest))
                .map(b => b.toString(16).padStart(2, '0'))
                .join('');
        } catch (_) {
            return null;
        }
    }

    async function waitForSocketDrain(getWs, maxBufferedBytes = MAX_WS_BUFFERED_BYTES, timeoutMs = 15000) {
        const deadline = Date.now() + timeoutMs;
        while (true) {
            const sock = typeof getWs === 'function' ? getWs() : null;
            if (!sock || sock.readyState !== 1) {
                throw new Error('Gateway WebSocket disconnected during upload');
            }
            if ((sock.bufferedAmount || 0) <= maxBufferedBytes) {
                return sock;
            }
            if (Date.now() > deadline) {
                throw new Error('Upload timed out waiting for network send buffer');
            }
            await delay(20);
        }
    }

    function clearEntryTimers(entry) {
        if (entry.inactivityTimer) {
            clearTimeout(entry.inactivityTimer);
            entry.inactivityTimer = null;
        }
    }

    function failEntry(uploadId, err) {
        const entry = activeUploads.get(uploadId);
        if (!entry) return;
        clearEntryTimers(entry);
        activeUploads.delete(uploadId);
        entry.error = err;
        if (entry.startReject) {
            const rej = entry.startReject;
            entry.startResolve = null;
            entry.startReject = null;
            rej(err);
        }
        if (entry.windowWake) {
            const wake = entry.windowWake;
            entry.windowWake = null;
            wake();
        }
        entry.reject(err);
    }

    function touchInactivity(uploadId, timeoutMs, timeoutMessage) {
        const entry = activeUploads.get(uploadId);
        if (!entry) return;
        clearEntryTimers(entry);
        entry.inactivityTimer = setTimeout(() => {
            failEntry(uploadId, new Error(timeoutMessage));
        }, timeoutMs);
    }

    function handleUploadAck(msg) {
        if (!msg || !msg.uploadId) return false;
        const entry = activeUploads.get(msg.uploadId);
        if (!entry) return false;

        entry.started = true;
        entry.ackedChunks = Math.max(entry.ackedChunks, Number(msg.nextChunkIndex || 0));
        entry.ackedBytes = Math.max(entry.ackedBytes, Number(msg.writtenBytes || 0));
        touchInactivity(msg.uploadId, entry.inactivityMs, 'Upload stalled (no ACK from phone)');

        if (entry.startResolve) {
            const res = entry.startResolve;
            entry.startResolve = null;
            entry.startReject = null;
            res();
        }
        if (entry.windowWake) {
            const wake = entry.windowWake;
            entry.windowWake = null;
            wake();
        }
        if (typeof entry.onAckProgress === 'function') {
            entry.onAckProgress(entry.ackedBytes, entry.ackedChunks);
        }
        return true;
    }

    function handleUploadStatus(msg) {
        if (!msg || !msg.uploadId) return false;
        const entry = activeUploads.get(msg.uploadId);
        if (!entry) return false;

        clearEntryTimers(entry);
        activeUploads.delete(msg.uploadId);

        if (msg.success) {
            if (entry.startResolve) {
                const res = entry.startResolve;
                entry.startResolve = null;
                entry.startReject = null;
                res();
            }
            if (entry.windowWake) {
                const wake = entry.windowWake;
                entry.windowWake = null;
                wake();
            }
            entry.resolve(msg);
        } else {
            const err = Object.assign(new Error(msg.error || 'Phone rejected uploaded file'), { _fromPhone: true });
            entry.error = err;
            if (entry.startReject) {
                const rej = entry.startReject;
                entry.startResolve = null;
                entry.startReject = null;
                rej(err);
            }
            if (entry.windowWake) {
                const wake = entry.windowWake;
                entry.windowWake = null;
                wake();
            }
            entry.reject(err);
        }
        return true;
    }

    async function waitForWindowCondition(entry, getWs, predicate) {
        while (!predicate()) {
            if (entry.error) throw entry.error;
            const sock = typeof getWs === 'function' ? getWs() : null;
            if (!sock || sock.readyState !== 1) {
                throw new Error('Gateway WebSocket disconnected during upload');
            }
            await new Promise(resolve => {
                entry.windowWake = resolve;
                setTimeout(() => {
                    if (entry.windowWake === resolve) {
                        entry.windowWake = null;
                        resolve();
                    }
                }, 150);
            });
        }
    }

    async function uploadFile(opts) {
        const {
            file,
            uploadId,
            targetDir,
            deviceId = null,
            getWs,
            chunkSize = DEFAULT_CHUNK_SIZE,
            windowChunks = DEFAULT_WINDOW_CHUNKS,
            startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
            inactivityTimeoutMs = DEFAULT_INACTIVITY_TIMEOUT_MS,
            onProgress = null
        } = opts || {};

        if (!file) throw new Error('Missing upload file');
        if (!uploadId) throw new Error('Missing uploadId');

        if (typeof onProgress === 'function') {
            onProgress({ offset: 0, ackedBytes: 0, totalSize: file.size, percent: 0, phase: 'hashing' });
        }

        const sha256 = await computeFileSha256(file);
        const startSock = await waitForSocketDrain(getWs);

        let entryResolve, entryReject;
        const completionPromise = new Promise((resolve, reject) => {
            entryResolve = resolve;
            entryReject = reject;
        });
        completionPromise.catch(() => {});

        let startResolve, startReject;
        const startPromise = new Promise((resolve, reject) => {
            startResolve = resolve;
            startReject = reject;
        });
        startPromise.catch(() => {});

        const entry = {
            uploadId,
            totalSize: file.size,
            ackedChunks: 0,
            ackedBytes: 0,
            started: false,
            error: null,
            inactivityMs: inactivityTimeoutMs,
            inactivityTimer: null,
            startResolve,
            startReject,
            windowWake: null,
            resolve: entryResolve,
            reject: entryReject,
            onAckProgress: (ackedBytes) => {
                if (typeof onProgress === 'function' && file.size > 0) {
                    const pct = Math.min(99, Math.round((ackedBytes / file.size) * 100));
                    onProgress({
                        offset: ackedBytes,
                        ackedBytes,
                        totalSize: file.size,
                        percent: pct,
                        phase: 'uploading'
                    });
                }
            }
        };

        activeUploads.set(uploadId, entry);
        touchInactivity(uploadId, startTimeoutMs, 'Phone did not respond to upload start (check connection / reinstall latest APK)');

        startSock.send(JSON.stringify({
            action: 'phone_file_upload_start',
            uploadId,
            fileName: file.name,
            totalSize: file.size,
            sha256: sha256 || undefined,
            targetDir,
            deviceId: deviceId || undefined
        }));

        try {
            await startPromise;

            let offset = 0;
            let chunkIndex = 0;

            while (offset < file.size) {
                await waitForWindowCondition(entry, getWs, () => (chunkIndex - entry.ackedChunks) < windowChunks);

                const sock = await waitForSocketDrain(getWs);
                const end = Math.min(offset + chunkSize, file.size);
                const slice = file.slice(offset, end);
                const arrayBuffer = await slice.arrayBuffer();
                const bytes = new Uint8Array(arrayBuffer);
                const base64Chunk = uint8ToBase64(bytes);

                sock.send(JSON.stringify({
                    action: 'phone_file_upload_chunk',
                    uploadId,
                    fileName: file.name,
                    deviceId: deviceId || undefined,
                    chunkIndex,
                    offset,
                    totalSize: file.size,
                    chunk: base64Chunk
                }));

                offset += bytes.byteLength;
                chunkIndex++;

                if (typeof onProgress === 'function') {
                    const shownBytes = Math.max(entry.ackedBytes, Math.min(offset, entry.ackedBytes + chunkSize));
                    const pct = file.size > 0 ? Math.min(99, Math.round((shownBytes / file.size) * 100)) : 99;
                    onProgress({
                        offset,
                        ackedBytes: entry.ackedBytes,
                        totalSize: file.size,
                        percent: pct,
                        chunkIndex,
                        phase: 'uploading'
                    });
                }
            }

            if (entry.ackedChunks < chunkIndex && typeof onProgress === 'function') {
                const pct = file.size > 0 ? Math.min(99, Math.round((entry.ackedBytes / file.size) * 100)) : 99;
                onProgress({
                    offset: file.size,
                    ackedBytes: entry.ackedBytes,
                    totalSize: file.size,
                    percent: pct,
                    phase: 'confirming'
                });
            }

            // Wait until the phone confirms writing all chunks before requesting finalize
            await waitForWindowCondition(entry, getWs, () => entry.ackedChunks >= chunkIndex);

            if (typeof onProgress === 'function') {
                onProgress({
                    offset: file.size,
                    ackedBytes: entry.ackedBytes,
                    totalSize: file.size,
                    percent: 100,
                    phase: 'verifying'
                });
            }

            const completeSock = await waitForSocketDrain(getWs);
            touchInactivity(uploadId, inactivityTimeoutMs, 'Timed out waiting for phone upload verification');
            completeSock.send(JSON.stringify({
                action: 'phone_file_upload_complete',
                uploadId,
                fileName: file.name,
                totalSize: file.size,
                sha256: sha256 || undefined,
                targetDir,
                deviceId: deviceId || undefined
            }));

            return await completionPromise;
        } catch (err) {
            const active = activeUploads.get(uploadId);
            if (active) {
                clearEntryTimers(active);
                activeUploads.delete(uploadId);
            }
            if (!err || !err._fromPhone) {
                const sock = typeof getWs === 'function' ? getWs() : null;
                if (sock && sock.readyState === 1) {
                    try {
                        sock.send(JSON.stringify({
                            action: 'cancel_phone_file_upload',
                            uploadId,
                            deviceId: deviceId || undefined
                        }));
                    } catch (_) {}
                }
            }
            throw err;
        }
    }

    const api = {
        DEFAULT_CHUNK_SIZE,
        DEFAULT_WINDOW_CHUNKS,
        uint8ToBase64,
        computeFileSha256,
        handleUploadAck,
        handleUploadStatus,
        uploadFile
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        root.RpUploadHelper = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
