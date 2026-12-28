// Integ®ate-RP Dedicated Hardware Camera Monitor
(function () {
    let ws = null;
    let isConnected = false;
    let isFacingFront = false;
    let isTorchOn = false;
    let isMirrorOn = false;
    let isFlipping = false;
    let flipTimeout = null;
    let cameraWatchdogTimer = null;

    const urlParams = new URLSearchParams(window.location.search);
    const targetDeviceId = urlParams.get('deviceId');
    let currentDeviceName = null;

    // FPS Meter
    let frameCount = 0;
    let lastFpsTime = Date.now();

    // DOM Elements
    const canvas = document.getElementById('cameraCanvas');
    const ctx = canvas.getContext('2d');
    const statusPill = document.getElementById('statusPill');
    const lblStatus = document.getElementById('lblStatus');
    const lensBadge = document.getElementById('lensBadge');
    const lblLens = document.getElementById('lblLens');
    const hudResolution = document.getElementById('hudResolution');
    const hudFps = document.getElementById('hudFps');
    const hudTorch = document.getElementById('hudTorch');
    const loadingOverlay = document.getElementById('cameraLoadingOverlay');
    const loadingSpinner = document.getElementById('loadingSpinner');
    const loadingTitle = document.getElementById('loadingTitle');
    const loadingDesc = document.getElementById('loadingDesc');
    const btnResumeStream = document.getElementById('btnResumeStream');
    const btnRetryStream = document.getElementById('btnRetryStream');

    const btnFlipCamera = document.getElementById('btnFlipCamera');
    const lblFlip = document.getElementById('lblFlip');
    const iconFlip = document.getElementById('iconFlip');
    const btnToggleTorch = document.getElementById('btnToggleTorch');
    const lblTorch = document.getElementById('lblTorch');
    const btnTakeSnapshot = document.getElementById('btnTakeSnapshot');
    const btnToggleMirror = document.getElementById('btnToggleMirror');
    const lblMirror = document.getElementById('lblMirror');
    const btnToggleFullscreen = document.getElementById('btnToggleFullscreen');
    const btnStopCamera = document.getElementById('btnStopCamera');
    const viewfinderWrapper = document.getElementById('viewfinderWrapper');
    const toastBanner = document.getElementById('toastBanner');
    const toastMessage = document.getElementById('toastMessage');

    // Live Frame Decoding State
    let isDecoding = false;
    let pendingBitmap = null;
    let isRafScheduled = false;
    let nextFrameBuffer = null;

    function extractCameraFrame(buffer) {
        const bytes = new Uint8Array(buffer);
        if (bytes.length >= 4 && bytes[0] === 0x49 && bytes[1] === 0x52 && bytes[2] === 0x50) {
            if (bytes[3] !== 0x02) return null; // Drop non-camera (screen) frames strictly
            return buffer.slice(4);
        }
        if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xD8) {
            return buffer;
        }
        return null;
    }

    function initWebSocket() {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const devQuery = targetDeviceId ? `&deviceId=${encodeURIComponent(targetDeviceId)}` : '';
        const url = `${protocol}//${window.location.host}/ws-browser?channel=camera${devQuery}`;
        ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';

        ws.onopen = () => {
            console.log('[Camera] Connected to gateway WebSocket (isolated camera channel)');
            isConnected = true;
            updateConnectionStatus(true);
            sendToGateway({
                action: 'subscribe_stream',
                channel: 'camera',
                deviceId: targetDeviceId || null
            });
            requestCameraStart();
        };

        ws.onmessage = (event) => {
            if (event.data instanceof ArrayBuffer) {
                const jpegBuffer = extractCameraFrame(event.data);
                if (jpegBuffer) {
                    renderVideoFrame(jpegBuffer);
                }
                return;
            }
            try {
                const msg = JSON.parse(event.data);
                handleTextMessage(msg);
            } catch (err) {
                console.warn('[Camera] Failed to parse gateway message:', err);
            }
        };

        ws.onclose = () => {
            console.log('[Camera] Gateway connection closed. Reconnecting in 2.5s...');
            isConnected = false;
            updateConnectionStatus(false);
            showOverlay('Connection Lost', 'Reconnecting to Integ®ate-RP host companion on phone...', true);
            setTimeout(initWebSocket, 2500);
        };

        ws.onerror = (err) => {
            console.error('[Camera] WebSocket error:', err);
        };
    }

    function clearCameraWatchdog() {
        if (cameraWatchdogTimer) {
            clearTimeout(cameraWatchdogTimer);
            cameraWatchdogTimer = null;
        }
    }

    function requestCameraStart() {
        clearCameraWatchdog();
        sendToGateway({
            action: 'subscribe_stream',
            channel: 'camera',
            deviceId: targetDeviceId || null
        });
        sendToGateway({ action: 'start_camera', front: isFacingFront });
        cameraWatchdogTimer = setTimeout(() => {
            cameraWatchdogTimer = null;
            if (loadingOverlay && loadingOverlay.style.display !== 'none') {
                showOverlay('Camera Timeout', 'No frames received from phone. Check phone Camera permission and tap Retry.', false);
                if (btnRetryStream) btnRetryStream.style.display = 'inline-flex';
                if (btnResumeStream) btnResumeStream.style.display = 'inline-flex';
            }
        }, 8000);
    }

    function sendToGateway(payload) {
        if (ws && ws.readyState === WebSocket.OPEN) {
            const outbound = targetDeviceId && !payload.deviceId
                ? { ...payload, deviceId: targetDeviceId }
                : payload;
            ws.send(JSON.stringify(outbound));
        }
    }

    function updateConnectionStatus(connected) {
        if (connected) {
            statusPill.className = 'status-pill';
            lblStatus.textContent = 'Live Feed';
        } else {
            statusPill.className = 'status-pill offline';
            lblStatus.textContent = 'Offline';
        }
    }

    function showOverlay(title, desc, showSpinner) {
        loadingTitle.textContent = title;
        loadingDesc.textContent = desc;
        loadingSpinner.style.display = showSpinner ? 'block' : 'none';
        loadingOverlay.style.display = 'flex';
        loadingOverlay.style.opacity = '1';
    }

    function hideOverlay() {
        if (loadingOverlay.style.display !== 'none') {
            loadingOverlay.style.opacity = '0';
            setTimeout(() => {
                loadingOverlay.style.display = 'none';
                if (btnResumeStream) btnResumeStream.style.display = 'none';
                if (btnRetryStream) btnRetryStream.style.display = 'none';
            }, 200);
        }
    }

    function handleTextMessage(msg) {
        const type = msg.type || msg.action;

        if (type === 'fleet_update' || (msg.fleet && Array.isArray(msg.fleet))) {
            const fleet = msg.fleet || msg.devices || [];
            const dev = fleet.find(d => d.id === (targetDeviceId || msg.activeDeviceId)) || fleet.find(d => d.isActive) || fleet[0];
            if (dev) {
                currentDeviceName = dev.name || dev.model;
                document.title = `Integ®ate-RP — [${currentDeviceName}] Remote Camera Feed`;
                if (lblStatus) {
                    lblStatus.textContent = `${currentDeviceName} • Live`;
                }
            }
        }

        if (targetDeviceId && msg.deviceId && msg.deviceId !== targetDeviceId) {
            return;
        }

        if (type === 'camera_info') {
            clearCameraWatchdog();
            if (msg.streaming === false) {
                console.warn('[Camera] Camera stream reported offline');
                onFlipFinished();
                showOverlay('Camera Stopped', 'Phone camera hardware is offline.', false);
                if (btnResumeStream) btnResumeStream.style.display = 'inline-flex';
                return;
            }
            isFacingFront = (msg.facing === 'front');
            onCameraFlipped(isFacingFront);
        } else if (type === 'camera_inventory') {
            console.log('[Camera] Phone camera hardware inventory:', msg.cameras);
        } else if (type === 'torch_status') {
            isTorchOn = !!msg.enabled;
            updateTorchUI();
        } else if (type === 'stream_error') {
            if (msg.channel === 'screen') return;
            clearCameraWatchdog();
            console.warn('[Camera] Stream error from phone:', msg.message);
            onFlipFinished();
            showOverlay('Camera Notice', msg.message || 'Camera sensor could not be started.', false);
            if (btnResumeStream) btnResumeStream.style.display = 'inline-flex';
            if (btnRetryStream) btnRetryStream.style.display = 'inline-flex';
        }
    }

    // Live Video Frame Rendering Engine (Zero Lag, vSync Buffered)
    function renderVideoFrame(buffer) {
        clearCameraWatchdog();
        hideOverlay();
        if (isFlipping) {
            onFlipFinished();
        }
        frameCount++;

        // Measure FPS
        const now = Date.now();
        if (now - lastFpsTime >= 1000) {
            const fps = Math.round((frameCount * 1000) / (now - lastFpsTime));
            hudFps.textContent = `${fps} FPS`;
            frameCount = 0;
            lastFpsTime = now;
        }

        if (isDecoding) {
            nextFrameBuffer = buffer;
            return;
        }
        isDecoding = true;

        const blob = new Blob([buffer], { type: 'image/jpeg' });
        if (window.createImageBitmap) {
            // Direct zero-copy GPU texture decoding (bypasses software EXIF parsing)
            createImageBitmap(blob).then((bitmap) => {
                isDecoding = false;
                if (pendingBitmap) {
                    try { pendingBitmap.close(); } catch (_) {}
                }
                pendingBitmap = bitmap;
                scheduleVsyncDraw();

                if (nextFrameBuffer) {
                    const nextBuf = nextFrameBuffer;
                    nextFrameBuffer = null;
                    renderVideoFrame(nextBuf);
                }
            }).catch(() => {
                isDecoding = false;
                fallbackImageRender(blob);
            });
        } else {
            isDecoding = false;
            fallbackImageRender(blob);
        }
    }

    function scheduleVsyncDraw() {
        if (isRafScheduled) return;
        isRafScheduled = true;
        requestAnimationFrame(() => {
            isRafScheduled = false;
            if (!pendingBitmap || !ctx || !canvas) return;
            const bitmap = pendingBitmap;
            pendingBitmap = null;

            if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
                canvas.width = bitmap.width;
                canvas.height = bitmap.height;
                hudResolution.textContent = `${bitmap.width} × ${bitmap.height}`;
                viewfinderWrapper.style.aspectRatio = `${bitmap.width} / ${bitmap.height}`;
            }

            ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            bitmap.close();
        });
    }

    function fallbackImageRender(blob) {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
            if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
                canvas.width = img.naturalWidth;
                canvas.height = img.naturalHeight;
                hudResolution.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
                viewfinderWrapper.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`;
            }
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            URL.revokeObjectURL(url);
        };
        img.src = url;
    }

    // Camera Flip Handling
    function onCameraFlipped(front) {
        onFlipFinished();
        lblLens.textContent = front ? 'Front Lens (Selfie)' : 'Rear Lens (Main)';
        lblFlip.textContent = front ? 'Flip to Rear Camera' : 'Flip to Front Camera';

        // Torch is unavailable on front lens
        btnToggleTorch.disabled = front;
        btnToggleTorch.style.opacity = front ? '0.35' : '1';
        btnToggleTorch.title = front ? 'Flashlight unavailable on front lens' : 'Toggle Flashlight';
        if (front && isTorchOn) {
            isTorchOn = false;
            updateTorchUI();
        }

        // Auto-enable mirror effect on front camera if desired
        if (front && !isMirrorOn) {
            setMirror(true);
        } else if (!front && isMirrorOn) {
            setMirror(false);
        }

        refreshIcons();
    }

    function onFlipFinished() {
        isFlipping = false;
        if (viewfinderWrapper) {
            viewfinderWrapper.classList.remove('flipping');
        }
        if (flipTimeout) {
            clearTimeout(flipTimeout);
            flipTimeout = null;
        }
        btnFlipCamera.disabled = false;
        iconFlip.classList.remove('spin');
    }

    function updateTorchUI() {
        lblTorch.textContent = isTorchOn ? 'Flashlight: ON' : 'Flashlight: OFF';
        btnToggleTorch.classList.toggle('active', isTorchOn);
        hudTorch.classList.toggle('active', isTorchOn);
    }

    function setMirror(mirror) {
        isMirrorOn = mirror;
        canvas.classList.toggle('mirrored', isMirrorOn);
        lblMirror.textContent = isMirrorOn ? 'Mirror: ON' : 'Mirror: OFF';
    }

    let toastBannerTimer = null;

    function showToast(msg, isError = false) {
        toastMessage.textContent = msg;
        toastBanner.classList.toggle('is-error', !!isError);
        const iconEl = document.getElementById('toastBannerIcon');
        if (iconEl) {
            iconEl.setAttribute('data-lucide', isError ? 'x' : 'check');
            refreshIcons();
        }
        toastBanner.classList.add('show');
        if (toastBannerTimer) clearTimeout(toastBannerTimer);
        toastBannerTimer = setTimeout(() => {
            toastBanner.classList.remove('show');
        }, 3200);
    }

    function refreshIcons() {
        if (window.lucide && typeof window.lucide.createIcons === 'function') {
            window.lucide.createIcons();
        }
    }

    // Action Event Listeners
    btnFlipCamera.addEventListener('click', () => {
        if (isFlipping) return;
        isFlipping = true;
        btnFlipCamera.disabled = true;
        iconFlip.classList.add('spin');
        lblFlip.textContent = 'Switching Camera...';
        if (viewfinderWrapper) {
            viewfinderWrapper.classList.add('flipping');
        }

        const targetFacing = isFacingFront ? 'back' : 'front';
        console.log(`[Camera] Sending switch_camera request (target: ${targetFacing})...`);
        sendToGateway({
            action: 'switch_camera',
            target: targetFacing,
            front: !isFacingFront
        });

        // Safety timeout in case phone takes longer to release HAL
        flipTimeout = setTimeout(() => {
            console.warn('[Camera] Flip camera timeout reached');
            onFlipFinished();
            lblFlip.textContent = isFacingFront ? 'Flip to Rear Camera' : 'Flip to Front Camera';
        }, 6000);
    });

    btnToggleTorch.addEventListener('click', () => {
        if (isFacingFront) return;
        sendToGateway({ action: 'toggle_torch' });
    });

    btnTakeSnapshot.addEventListener('click', () => {
        if (!canvas) return;
        try {
            const dataUrl = canvas.toDataURL('image/jpeg', 0.95);
            const dateStr = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const filename = `integrate_rp_snap_${isFacingFront ? 'front' : 'rear'}_${dateStr}.jpg`;

            const link = document.createElement('a');
            link.download = filename;
            link.href = dataUrl;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);

            showToast(`Snapshot saved: ${filename}`);
        } catch (e) {
            console.error('[Camera] Snapshot error:', e);
            showToast('Failed to save snapshot', true);
        }
    });

    btnToggleMirror.addEventListener('click', () => {
        setMirror(!isMirrorOn);
    });

    btnToggleFullscreen.addEventListener('click', () => {
        if (!document.fullscreenElement) {
            viewfinderWrapper.requestFullscreen().catch(err => {
                console.warn('Fullscreen error:', err);
            });
        } else {
            document.exitFullscreen().catch(_ => {});
        }
    });

    // Explicit Stop Camera Action
    btnStopCamera.addEventListener('click', () => {
        console.log('[Camera] Stopping camera feed and powering down sensor...');
        clearCameraWatchdog();
        sendToGateway({ action: 'stop_camera' });
        sendToGateway({ action: 'subscribe_stream', channel: 'none', deviceId: targetDeviceId || null });
        showOverlay('Camera Stopped', 'Camera sensor powered down on phone to conserve battery.', false);
        if (btnResumeStream) btnResumeStream.style.display = 'inline-flex';
        if (btnRetryStream) btnRetryStream.style.display = 'none';
        hudFps.textContent = '0 FPS';
    });

    // Resume Stream Action
    btnResumeStream.addEventListener('click', () => {
        btnResumeStream.style.display = 'none';
        showOverlay('Starting Camera...', 'Activating camera sensor on phone...', true);
        requestCameraStart();
    });

    btnRetryStream.addEventListener('click', () => {
        btnRetryStream.style.display = 'none';
        showOverlay('Re-initializing Camera...', 'Requesting feed from companion station...', true);
        requestCameraStart();
    });

    // Unsubscribe this camera tab cleanly without stopping unrelated screen control tabs
    function releaseCameraTabSubscription() {
        sendToGateway({ action: 'subscribe_stream', channel: 'none', deviceId: targetDeviceId || null });
    }
    window.addEventListener('beforeunload', releaseCameraTabSubscription);
    window.addEventListener('pagehide', releaseCameraTabSubscription);

    // Initialize
    refreshIcons();
    initWebSocket();
})();
