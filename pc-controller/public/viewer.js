// Integ®ate-RP Standalone Fullscreen Viewport
let ws = null;
let phoneWidth = 1080;
let phoneHeight = 2400;
let showBoxLabels = true;
let isMouseDown = false;
let dragStartX = 0;
let dragStartY = 0;
let dragStartTime = 0;
let currentSkeletonTree = null;
let isStreamRunning = true;
let activeFps = 30;
let isRecording = false;
let lastRecordedFilename = '';
let lastRecordedFilePath = '';
let viewerSkeletonCaptureTimer = null;

// Parse mode directly from URL query param (?mode=silent, ?mode=video, ?mode=camera, or ?mode=skeleton)
const urlParams = new URLSearchParams(window.location.search);
const rawMode = urlParams.get('mode');
let activeMode = rawMode === 'video' ? 'video' : (rawMode === 'camera' ? 'camera' : (rawMode === 'skeleton' ? 'skeleton' : 'silent'));
const targetDeviceId = urlParams.get('deviceId');
let currentDeviceName = null;

// DOM Elements
const canvas = document.getElementById('popoutCanvas');
const ctx = canvas.getContext('2d');
const videoCanvas = document.getElementById('popoutVideoCanvas');
const videoCtx = videoCanvas ? videoCanvas.getContext('2d') : null;
const viewport = document.getElementById('popoutViewport');
const popoutStatus = document.getElementById('popoutStatus');
const popoutDot = document.getElementById('popoutDot');
const modeBadge = document.getElementById('modeBadge');
const modeSubText = document.getElementById('modeSubText');
const btnToggleStream = document.getElementById('btnToggleStream');
const streamStatusIcon = document.getElementById('streamStatusIcon');
const streamStatusText = document.getElementById('streamStatusText');
const popoutPausedOverlay = document.getElementById('popoutPausedOverlay');
const pausedOverlayTitle = document.getElementById('pausedOverlayTitle');
const pausedOverlayDesc = document.getElementById('pausedOverlayDesc');
const btnPopoutResumeStreamOverlay = document.getElementById('btnPopoutResumeStreamOverlay');
const skeletonControlsSection = document.getElementById('skeletonControlsSection');
const videoControlsSection = document.getElementById('videoControlsSection');
const cameraControlsSection = document.getElementById('cameraControlsSection');
const btnViewerFlipCam = document.getElementById('btnViewerFlipCam');
const lblViewerLens = document.getElementById('lblViewerLens');
const btnViewerToggleTorch = document.getElementById('btnViewerToggleTorch');
const lblViewerTorch = document.getElementById('lblViewerTorch');
const btnViewerSnapshot = document.getElementById('btnViewerSnapshot');
let hoveredSkeletonNode = null; // Tracks element under cursor for neon glow outline
const textInput = document.getElementById('popoutTextInput');
const btnPopoutSendText = document.getElementById('btnPopoutSendText');

let currentFacingFront = false;
let isTorchOn = false;

function updateViewerTitle() {
    const devPrefix = currentDeviceName ? `[${currentDeviceName}] ` : '';
    const modeTitles = {
        silent: 'Silent Screen Share',
        video: 'Live Video Stream',
        camera: 'Remote Camera Feed',
        skeleton: 'Skeleton Remote'
    };
    document.title = `Integ®ate-RP — ${devPrefix}${modeTitles[activeMode] || 'Remote Viewport'}`;
}

// Setup UI based on Active Mode
function setupModeUI() {
    const rightDock = document.querySelector('.side-dock.right-dock');
    if (rightDock && activeMode !== 'camera') rightDock.style.display = 'flex';

    updateViewerTitle();

    if (activeMode === 'silent') {
        if (modeBadge) {
            modeBadge.innerHTML = '<i data-lucide="zap" class="ui-icon-xs"></i> <span>SILENT SCREEN</span>';
            modeBadge.className = 'mode-badge silent';
        }
        if (modeSubText) {
            modeSubText.textContent = currentDeviceName ? `${currentDeviceName} • Zero-Prompt Mirror (~20 FPS)` : 'Zero-Prompt Fluent Mirror (~20 FPS)';
        }
        if (viewport) {
            viewport.classList.add('mode-silent');
            viewport.classList.remove('mode-video');
            viewport.classList.remove('mode-camera');
        }
        if (videoControlsSection) videoControlsSection.style.display = 'none';
        if (skeletonControlsSection) skeletonControlsSection.style.display = 'none';
        if (cameraControlsSection) cameraControlsSection.style.display = 'none';
        if (videoCanvas) videoCanvas.style.display = 'block';
        if (canvas) canvas.style.display = 'none';
        if (streamStatusText) streamStatusText.textContent = 'Stop Silent Stream';
        if (pausedOverlayTitle) pausedOverlayTitle.textContent = 'Silent Stream Paused';
        if (pausedOverlayDesc) pausedOverlayDesc.textContent = 'Screen capture suspended to conserve phone battery.';
    } else if (activeMode === 'camera') {
        if (modeBadge) {
            modeBadge.innerHTML = '<i data-lucide="camera" class="ui-icon-xs"></i> <span>REMOTE CAMERA</span>';
            modeBadge.className = 'mode-badge camera';
        }
        if (modeSubText) {
            modeSubText.textContent = currentDeviceName ? `${currentDeviceName} • Dual Lens Live Feed` : 'Dual Lens Live Feed';
        }
        if (viewport) {
            viewport.classList.add('mode-camera');
            viewport.classList.remove('mode-video');
            viewport.classList.remove('mode-silent');
        }
        if (videoControlsSection) videoControlsSection.style.display = 'none';
        if (skeletonControlsSection) skeletonControlsSection.style.display = 'none';
        if (cameraControlsSection) cameraControlsSection.style.display = 'block';
        if (videoCanvas) videoCanvas.style.display = 'block';
        if (canvas) canvas.style.display = 'none';
        if (streamStatusText) streamStatusText.textContent = 'Stop Camera';
        if (pausedOverlayTitle) pausedOverlayTitle.textContent = 'Camera Feed Paused';
        if (pausedOverlayDesc) pausedOverlayDesc.textContent = 'Camera sensor suspended to conserve phone battery.';
        const rightDock = document.querySelector('.side-dock.right-dock');
        if (rightDock) rightDock.style.display = 'none';
    } else if (activeMode === 'video') {
        if (modeBadge) {
            modeBadge.innerHTML = '<i data-lucide="monitor" class="ui-icon-xs"></i> <span>LIVE SCREEN VIDEO</span>';
            modeBadge.className = 'mode-badge video';
        }
        if (modeSubText) {
            modeSubText.textContent = currentDeviceName ? `${currentDeviceName} • Hardware Mirror 30 FPS` : 'Hardware Mirror 30 FPS';
        }
        if (viewport) {
            viewport.classList.add('mode-video');
            viewport.classList.remove('mode-camera');
            viewport.classList.remove('mode-silent');
        }
        if (videoControlsSection) videoControlsSection.style.display = 'block';
        if (skeletonControlsSection) skeletonControlsSection.style.display = 'none';
        if (cameraControlsSection) cameraControlsSection.style.display = 'none';
        if (videoCanvas) videoCanvas.style.display = 'block';
        if (canvas) canvas.style.display = 'none';
        if (streamStatusText) streamStatusText.textContent = 'Stop Video';
        if (pausedOverlayTitle) pausedOverlayTitle.textContent = 'Video Stream Paused';
        if (pausedOverlayDesc) pausedOverlayDesc.textContent = 'Conserving phone battery, GPU & bandwidth.';
    } else {
        if (modeBadge) {
            modeBadge.innerHTML = '<i data-lucide="zap" class="ui-icon-xs"></i> <span>SKELETON REMOTE</span>';
            modeBadge.className = 'mode-badge skeleton';
        }
        if (modeSubText) {
            modeSubText.textContent = currentDeviceName ? `${currentDeviceName} • Zero-Popup Low Bandwidth` : 'Zero-Popup Low Bandwidth';
        }
        if (viewport) {
            viewport.classList.remove('mode-video');
            viewport.classList.remove('mode-camera');
            viewport.classList.remove('mode-silent');
        }
        if (videoControlsSection) videoControlsSection.style.display = 'none';
        if (skeletonControlsSection) skeletonControlsSection.style.display = 'block';
        if (cameraControlsSection) cameraControlsSection.style.display = 'none';
        if (videoCanvas) videoCanvas.style.display = 'none';
        if (canvas) canvas.style.display = 'block';
        if (streamStatusText) streamStatusText.textContent = 'Stop Skeleton';
        if (pausedOverlayTitle) pausedOverlayTitle.textContent = 'Skeleton Remote Paused';
        if (pausedOverlayDesc) pausedOverlayDesc.textContent = 'Paused accessibility UI inspection.';
    }

    // Screen Recording availability: Active for all 3 screen modes (silent, video, skeleton); hidden only in camera viewfinder
    const recSec = document.getElementById('dockRecordingSection') || document.querySelector('.dock-recording-section');
    if (recSec) {
        recSec.style.display = (activeMode === 'camera') ? 'none' : 'flex';
    }
    if (typeof isRecording !== 'undefined' && isRecording && activeMode === 'skeleton') {
        startViewerSkeletonCapture();
    } else {
        stopViewerSkeletonCapture();
    }

    // Update active state on dock mode buttons
    const modeBtns = {
        silent: document.getElementById('btnModeSilent'),
        video: document.getElementById('btnModeVideo'),
        camera: document.getElementById('btnModeCamera'),
        skeleton: document.getElementById('btnModeSkeleton')
    };
    Object.entries(modeBtns).forEach(([m, btn]) => {
        if (!btn) return;
        if (m === activeMode) {
            btn.classList.add('active');
            btn.style.background = 'rgba(245, 158, 11, 0.25)';
            btn.style.borderColor = 'rgba(245, 158, 11, 0.6)';
            btn.style.color = '#fff';
        } else {
            btn.classList.remove('active');
            btn.style.background = '';
            btn.style.borderColor = '';
            btn.style.color = '';
        }
    });

    // Propagate deviceId to any sub-links if present
    if (targetDeviceId) {
        document.querySelectorAll('a[href^="/camera.html"]').forEach(a => {
            a.href = `/camera.html?deviceId=${encodeURIComponent(targetDeviceId)}`;
        });
        document.querySelectorAll('a[href^="/explorer.html"]').forEach(a => {
            a.href = `/explorer.html?deviceId=${encodeURIComponent(targetDeviceId)}`;
        });
    }

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
    }
}

function getViewerChannel(mode) {
    if (mode === 'camera') return 'camera';
    if (mode === 'silent' || mode === 'video') return 'screen';
    return 'none';
}

function extractViewerChannelFrame(buffer, expectedChannel) {
    const bytes = new Uint8Array(buffer);
    if (bytes.length >= 4 && bytes[0] === 0x49 && bytes[1] === 0x52 && bytes[2] === 0x50) {
        const ch = bytes[3] === 0x02 ? 'camera' : 'screen';
        if (ch !== expectedChannel) return null;
        return buffer.slice(4);
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xD8) {
        return buffer;
    }
    return null;
}

function switchMode(newMode) {
    if (activeMode === newMode) return;
    if (typeof isRecording !== 'undefined' && isRecording) {
        stopRecording();
    }
    activeMode = newMode;
    isStreamRunning = true;
    const url = new URL(window.location.href);
    url.searchParams.set('mode', newMode);
    if (targetDeviceId) {
        url.searchParams.set('deviceId', targetDeviceId);
    }
    window.history.replaceState({}, '', url.toString());
    setupModeUI();

    const ch = getViewerChannel(activeMode);
    sendToGateway({
        action: 'subscribe_stream',
        channel: ch,
        deviceId: targetDeviceId || null
    });
    if (activeMode === 'camera') {
        sendToGateway({ action: 'start_camera', front: currentFacingFront });
    } else if (activeMode === 'skeleton') {
        sendToGateway({ action: 'set_screen_mode', mode: 'skeleton' });
        sendToGateway({ action: 'get_skeleton_tree' });
    } else {
        sendToGateway({ action: 'start_screen', mode: activeMode });
    }
}

// Bind dock mode buttons
const btnModeSilent = document.getElementById('btnModeSilent');
const btnModeVideo = document.getElementById('btnModeVideo');
const btnModeCamera = document.getElementById('btnModeCamera');
const btnModeSkeleton = document.getElementById('btnModeSkeleton');

if (btnModeSilent) btnModeSilent.addEventListener('click', () => switchMode('silent'));
if (btnModeVideo) btnModeVideo.addEventListener('click', () => switchMode('video'));
if (btnModeCamera) btnModeCamera.addEventListener('click', () => switchMode('camera'));
if (btnModeSkeleton) btnModeSkeleton.addEventListener('click', () => switchMode('skeleton'));

setupModeUI();

function initWebSocket() {
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const initialCh = getViewerChannel(activeMode);
    const devQuery = targetDeviceId ? `&deviceId=${encodeURIComponent(targetDeviceId)}` : '';
    const wsUrl = `${wsProtocol}//${window.location.host}/ws-browser?channel=${initialCh}${devQuery}`;
    ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
        const ch = getViewerChannel(activeMode);
        sendToGateway({
            action: 'subscribe_stream',
            channel: ch,
            deviceId: targetDeviceId || null
        });
        if (activeMode === 'camera') {
            sendToGateway({ action: 'start_camera', front: currentFacingFront });
        } else if (activeMode === 'skeleton') {
            sendToGateway({ action: 'set_screen_mode', mode: 'skeleton' });
            sendToGateway({ action: 'get_skeleton_tree' });
        } else {
            sendToGateway({ action: 'start_screen', mode: activeMode });
        }
    };

    ws.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
            if (!isStreamRunning) return;
            const expectedCh = getViewerChannel(activeMode);
            if (expectedCh === 'none') return;
            const jpegBuffer = extractViewerChannelFrame(event.data, expectedCh);
            if (jpegBuffer) {
                renderVideoFrame(jpegBuffer);
            }
            return;
        }
        try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'fleet_update' || (msg.fleet && Array.isArray(msg.fleet))) {
                const fleet = msg.fleet || msg.devices || [];
                const dev = fleet.find(d => d.id === (targetDeviceId || msg.activeDeviceId)) || fleet.find(d => d.isActive) || fleet[0];
                if (dev) {
                    currentDeviceName = dev.name || dev.model;
                    updateViewerTitle();
                    if (modeSubText) {
                        if (activeMode === 'silent') {
                            modeSubText.textContent = `${currentDeviceName} • Zero-Prompt Mirror (~20 FPS)`;
                        } else if (activeMode === 'video') {
                            modeSubText.textContent = `${currentDeviceName} • Hardware Mirror 30 FPS`;
                        } else if (activeMode === 'camera') {
                            modeSubText.textContent = `${currentDeviceName} • Dual Lens Live Feed`;
                        } else {
                            modeSubText.textContent = `${currentDeviceName} • Zero-Popup Low Bandwidth`;
                        }
                    }
                }
            }

            if (targetDeviceId && msg.deviceId && msg.deviceId !== targetDeviceId && msg.type !== 'fleet_update') {
                return;
            }

            if (msg.type === 'initial_state' || msg.type === 'status_change') {
                const state = msg.state || 'DISCONNECTED';
                if (popoutStatus) popoutStatus.textContent = state;
                if (popoutDot) popoutDot.className = `dot ${state.toLowerCase()}`;
                if (msg.screenWidth) phoneWidth = msg.screenWidth;
                if (msg.screenHeight) phoneHeight = msg.screenHeight;
                document.documentElement.style.setProperty('--phone-ratio', `${phoneWidth} / ${phoneHeight}`);
                if (videoCanvas) {
                    videoCanvas.width = phoneWidth;
                    videoCanvas.height = phoneHeight;
                }
                if (canvas) {
                    canvas.width = phoneWidth;
                    canvas.height = phoneHeight;
                }
                if (msg.telemetry && msg.telemetry.battery !== undefined) {
                    const bEl = document.getElementById('popoutStatusBarBattery');
                    if (bEl) {
                        const iconName = msg.telemetry.charging ? 'battery-charging' : 'battery';
                        bEl.innerHTML = `<i data-lucide="${iconName}" class="status-bar-icon"></i> <span>${msg.telemetry.battery}%</span>`;
                        if (window.lucide && typeof window.lucide.createIcons === 'function') {
                            window.lucide.createIcons();
                        }
                    }
                }
                if (msg.skeletonTree && activeMode === 'skeleton') {
                    renderSkeleton(msg.skeletonTree);
                }
            } else if (msg.type === 'screen_metrics') {
                if (msg.screenWidth) phoneWidth = msg.screenWidth;
                if (msg.screenHeight) phoneHeight = msg.screenHeight;
                document.documentElement.style.setProperty('--phone-ratio', `${phoneWidth} / ${phoneHeight}`);
                if (videoCanvas) {
                    videoCanvas.width = phoneWidth;
                    videoCanvas.height = phoneHeight;
                }
                if (canvas) {
                    canvas.width = phoneWidth;
                    canvas.height = phoneHeight;
                }
            } else if (msg.type === 'skeleton_tree') {
                if (msg.screenWidth) phoneWidth = msg.screenWidth;
                if (msg.screenHeight) phoneHeight = msg.screenHeight;
                document.documentElement.style.setProperty('--phone-ratio', `${phoneWidth} / ${phoneHeight}`);
                if (videoCanvas) {
                    videoCanvas.width = phoneWidth;
                    videoCanvas.height = phoneHeight;
                }
                if (canvas) {
                    canvas.width = phoneWidth;
                    canvas.height = phoneHeight;
                }
                if (msg.tree) {
                    currentSkeletonTree = msg.tree;
                    if (activeMode === 'skeleton') {
                        renderSkeleton(msg.tree);
                    }
                }
            } else if (msg.type === 'telemetry_update') {
                if (msg.telemetry && msg.telemetry.battery !== undefined) {
                    const bEl = document.getElementById('popoutStatusBarBattery');
                    if (bEl) {
                        const iconName = msg.telemetry.charging ? 'battery-charging' : 'battery';
                        bEl.innerHTML = `<i data-lucide="${iconName}" class="status-bar-icon"></i> <span>${msg.telemetry.battery}%</span>`;
                        if (window.lucide && typeof window.lucide.createIcons === 'function') {
                            window.lucide.createIcons();
                        }
                    }
                }
            } else if (msg.type === 'skeleton_update') {
                if (msg.screenWidth) phoneWidth = msg.screenWidth;
                if (msg.screenHeight) phoneHeight = msg.screenHeight;
                document.documentElement.style.setProperty('--phone-ratio', `${phoneWidth} / ${phoneHeight}`);
                if (videoCanvas) {
                    videoCanvas.width = phoneWidth;
                    videoCanvas.height = phoneHeight;
                }
                if (canvas) {
                    canvas.width = phoneWidth;
                    canvas.height = phoneHeight;
                }
                currentSkeletonTree = msg.tree;
                if (activeMode === 'skeleton') {
                    if (popoutPausedOverlay && isStreamRunning) {
                        popoutPausedOverlay.style.display = 'none';
                    }
                    renderSkeleton(msg.tree);
                }
            } else if (msg.type === 'skeleton_error') {
                if (activeMode === 'skeleton') {
                    if (pausedOverlayTitle) pausedOverlayTitle.textContent = 'Accessibility Notice';
                    if (pausedOverlayDesc) pausedOverlayDesc.textContent = msg.message || 'Accessibility Service not running on phone.';
                    if (popoutPausedOverlay) popoutPausedOverlay.style.display = 'flex';
                }
            } else if (msg.type === 'camera_info') {
                currentFacingFront = (msg.facing === 'front');
                updateCameraUI();
            } else if (msg.type === 'torch_status') {
                isTorchOn = !!msg.enabled;
                updateTorchUI();
            } else if (msg.type === 'quality_changed') {
                if (msg.quality && msg.quality.fps) {
                    activeFps = msg.quality.fps;
                    updateFpsButtons(activeFps);
                }
            } else if (msg.type === 'screen_black_state') {
                isViewerBlackoutActive = !!msg.enabled;
                updateViewerBlackoutUI();
            } else if (msg.type === 'stream_error') {
                if (activeMode === 'camera' && msg.channel === 'screen') return;
                if (activeMode !== 'camera' && msg.channel === 'camera') return;
                const title = activeMode === 'camera' ? 'Camera Error' : (activeMode === 'silent' ? 'Silent Stream Notice' : 'Stream Notice');
                if (pausedOverlayTitle) pausedOverlayTitle.textContent = title;
                if (pausedOverlayDesc) pausedOverlayDesc.textContent = msg.message || 'Stream unavailable';
                if (popoutPausedOverlay) popoutPausedOverlay.style.display = 'flex';
            } else if (msg.type === 'recording_status') {
                isRecording = !!msg.isRecording;
                updateRecordingUI(isRecording);
                if (msg.filename) lastRecordedFilename = msg.filename;
                if (msg.filePath) lastRecordedFilePath = msg.filePath;
            } else if (msg.type === 'recording_progress') {
                isRecording = true;
                updateRecordingUI(true);
                const recTimerText = document.getElementById('recTimerText');
                if (recTimerText) recTimerText.textContent = formatRecordTime(msg.durationSec || 0);
                const viewportRecTimer = document.getElementById('viewportRecTimer');
                if (viewportRecTimer) viewportRecTimer.textContent = `REC ${formatRecordTime(msg.durationSec || 0)}`;
                const recSizeText = document.getElementById('recSizeText');
                if (recSizeText && msg.sizeMb) recSizeText.textContent = msg.sizeMb;
            } else if (msg.type === 'recording_finished') {
                isRecording = false;
                updateRecordingUI(false);
                lastRecordedFilename = msg.filename || '';
                lastRecordedFilePath = msg.filePath || '';
                showRecordingToast(msg.filename || 'Integrate-RP_Recording.mkv', msg.sizeMb || '0.0 MB', msg.filePath || '');
            } else if (msg.type === 'recording_error') {
                isRecording = false;
                updateRecordingUI(false);
                alert('Recording Error: ' + (msg.message || 'Unknown server error'));
            }
        } catch (_) {}
    };

    ws.onclose = () => {
        if (popoutStatus) popoutStatus.textContent = 'RECONNECTING...';
        if (popoutDot) popoutDot.className = 'dot connecting';
        setTimeout(initWebSocket, 2000);
    };
}

function sendToGateway(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        const outbound = (targetDeviceId && !payload.deviceId)
            ? { ...payload, deviceId: targetDeviceId }
            : payload;
        ws.send(JSON.stringify(outbound));
    }
}

// Dedicated Stream Start / Stop Control (Isolated per channel: screen vs camera)
function setStreamRunning(running) {
    isStreamRunning = running;
    const modeName = activeMode === 'silent' ? 'Silent Screen' : (activeMode === 'camera' ? 'Camera' : (activeMode === 'video' ? 'Video' : 'Skeleton'));

    if (isStreamRunning) {
        if (streamStatusIcon) streamStatusIcon.innerHTML = '<i data-lucide="pause" class="ui-icon-sm"></i>';
        if (streamStatusText) streamStatusText.textContent = `Stop ${modeName}`;
        if (btnToggleStream) btnToggleStream.classList.remove('paused');
        if (popoutPausedOverlay) popoutPausedOverlay.style.display = 'none';

        sendToGateway({
            action: 'subscribe_stream',
            channel: getViewerChannel(activeMode),
            deviceId: targetDeviceId || null
        });
        if (activeMode === 'camera') {
            sendToGateway({ action: 'start_camera', front: currentFacingFront });
        } else if (activeMode === 'video' || activeMode === 'silent') {
            sendToGateway({ action: 'resume_screen', mode: activeMode });
        } else {
            sendToGateway({ action: 'get_skeleton_tree' });
            if (currentSkeletonTree) {
                renderSkeleton(currentSkeletonTree);
            }
        }
    } else {
        if (streamStatusIcon) streamStatusIcon.innerHTML = '<i data-lucide="play" class="ui-icon-sm"></i>';
        if (streamStatusText) streamStatusText.textContent = `Start ${modeName}`;
        if (btnToggleStream) btnToggleStream.classList.add('paused');
        if (popoutPausedOverlay) popoutPausedOverlay.style.display = 'flex';

        sendToGateway({
            action: 'subscribe_stream',
            channel: 'none',
            deviceId: targetDeviceId || null
        });
        if (activeMode === 'camera') {
            sendToGateway({ action: 'stop_camera' });
        } else if (activeMode === 'video' || activeMode === 'silent') {
            sendToGateway({ action: 'pause_screen' });
        } else {
            // Clear canvas when skeleton stream paused
            ctx.clearRect(0, 0, canvas.width, canvas.height);
        }
    }
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
    }
}

if (btnToggleStream) {
    btnToggleStream.addEventListener('click', () => setStreamRunning(!isStreamRunning));
}
if (btnPopoutResumeStreamOverlay) {
    btnPopoutResumeStreamOverlay.addEventListener('click', () => setStreamRunning(true));
}



// Framerate selector (Video Mode Only)
const fpsButtons = document.querySelectorAll('.btn-fps');
fpsButtons.forEach(btn => {
    btn.addEventListener('click', () => {
        const fps = parseInt(btn.getAttribute('data-fps'), 10);
        activeFps = fps;
        updateFpsButtons(fps);
        sendToGateway({
            action: 'set_quality',
            quality: { fps }
        });
    });
});

function updateFpsButtons(fps) {
    fpsButtons.forEach(b => {
        if (parseInt(b.getAttribute('data-fps'), 10) === fps) {
            b.classList.add('active');
        } else {
            b.classList.remove('active');
        }
    });
}

// Live Video, Silent & Camera Frame Streaming Render Engine (Zero Lag, vSync Buffered)
let isDecodingFrame = false;
let pendingBitmap = null;
let isRafScheduled = false;
let nextFrameBuffer = null;

function scheduleVsyncDraw() {
    if (isRafScheduled) return;
    isRafScheduled = true;
    requestAnimationFrame(() => {
        isRafScheduled = false;
        if (!pendingBitmap || !videoCtx || !videoCanvas) return;
        const bitmap = pendingBitmap;
        pendingBitmap = null;

        if (activeMode === 'camera' || activeMode === 'silent') {
            if (videoCanvas.width !== bitmap.width || videoCanvas.height !== bitmap.height) {
                videoCanvas.width = bitmap.width;
                videoCanvas.height = bitmap.height;
                document.documentElement.style.setProperty('--phone-ratio', `${bitmap.width} / ${bitmap.height}`);
            }
        } else {
            if (videoCanvas.width !== phoneWidth || videoCanvas.height !== phoneHeight) {
                videoCanvas.width = phoneWidth;
                videoCanvas.height = phoneHeight;
            }
        }
        videoCtx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
        videoCtx.drawImage(bitmap, 0, 0, videoCanvas.width, videoCanvas.height);
        bitmap.close();
    });
}

function renderVideoFrame(buffer) {
    if (!isStreamRunning || (activeMode !== 'video' && activeMode !== 'camera' && activeMode !== 'silent') || !videoCtx || !videoCanvas) return;
    if (isDecodingFrame) {
        nextFrameBuffer = buffer; // Buffer latest frame so it is never dropped
        return;
    }
    isDecodingFrame = true;

    const blob = new Blob([buffer], { type: 'image/jpeg' });
    if (window.createImageBitmap) {
        createImageBitmap(blob).then((bitmap) => {
            isDecodingFrame = false;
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
            isDecodingFrame = false;
            fallbackImageRender(blob);

            if (nextFrameBuffer) {
                const nextBuf = nextFrameBuffer;
                nextFrameBuffer = null;
                renderVideoFrame(nextBuf);
            }
        });
    } else {
        isDecodingFrame = false;
        fallbackImageRender(blob);
        if (nextFrameBuffer) {
            const nextBuf = nextFrameBuffer;
            nextFrameBuffer = null;
            renderVideoFrame(nextBuf);
        }
    }
}

function fallbackImageRender(blob) {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
        if (activeMode === 'camera' || activeMode === 'silent') {
            if (videoCanvas.width !== img.width || videoCanvas.height !== img.height) {
                videoCanvas.width = img.width;
                videoCanvas.height = img.height;
                document.documentElement.style.setProperty('--phone-ratio', `${img.width} / ${img.height}`);
            }
        } else {
            if (videoCanvas.width !== phoneWidth || videoCanvas.height !== phoneHeight) {
                videoCanvas.width = phoneWidth;
                videoCanvas.height = phoneHeight;
            }
        }
        videoCtx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
        videoCtx.drawImage(img, 0, 0, videoCanvas.width, videoCanvas.height);
        URL.revokeObjectURL(url);
    };
    img.src = url;
}

// Ellipsis Text Truncation (Eliminates horizontal character squeeze)
function drawTruncatedText(ctx, text, x, y, maxWidth) {
    if (!text || maxWidth <= 0) return;
    if (ctx.measureText(text).width <= maxWidth) {
        ctx.fillText(text, x, y);
        return;
    }
    let truncated = text;
    while (truncated.length > 1 && ctx.measureText(truncated + '…').width > maxWidth) {
        truncated = truncated.slice(0, -1);
    }
    ctx.fillText(truncated + '…', x, y);
}

// Find deepest interactive node under coordinates
function findNodeAt(node, x, y) {
    if (!node || !node.bounds) return null;
    const [left, top, right, bottom] = node.bounds;
    if (x < left || x > right || y < top || y > bottom) return null;

    if (node.children && Array.isArray(node.children)) {
        for (let i = node.children.length - 1; i >= 0; i--) {
            const found = findNodeAt(node.children[i], x, y);
            if (found) return found;
        }
    }

    const width = right - left;
    const height = bottom - top;
    const isFullScreen = width >= phoneWidth - 10 && height >= phoneHeight - 10;
    if (!isFullScreen && (node.isClickable || node.isEditable || (node.text && node.text.trim().length > 0))) {
        return node;
    }
    return null;
}

// Skeleton Rendering Engine (Enhanced Glassmorphic Architecture)
function renderSkeleton(tree) {
    if (!tree) return;
    if (canvas.width !== phoneWidth || canvas.height !== phoneHeight) {
        canvas.width = phoneWidth;
        canvas.height = phoneHeight;
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (activeMode === 'video' || !isStreamRunning) {
        return;
    }

    renderSkeletonEnhanced(tree);
}

// ----------------------------------------------------------------------
// Enhanced Modern Skeleton Engine (Glassmorphic + Anti-Squish + Hover)
// ----------------------------------------------------------------------
function renderSkeletonEnhanced(tree) {
    // Deep slate background with subtle cyber grid
    ctx.fillStyle = '#0a0f1d';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = 'rgba(30, 41, 59, 0.4)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let y = 0; y < canvas.height; y += 120) {
        ctx.moveTo(0, y);
        ctx.lineTo(canvas.width, y);
    }
    for (let x = 0; x < canvas.width; x += 120) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, canvas.height);
    }
    ctx.stroke();

    drawEnhancedNode(tree, null);

    // Render active hover highlight if mouse is currently over an element
    if (hoveredSkeletonNode && hoveredSkeletonNode.bounds) {
        const [l, t, r, b] = hoveredSkeletonNode.bounds;
        const w = r - l;
        const h = b - t;
        ctx.save();
        ctx.strokeStyle = '#60a5fa';
        ctx.lineWidth = 4;
        ctx.shadowColor = '#3b82f6';
        ctx.shadowBlur = 18;
        roundRect(ctx, l - 2, t - 2, w + 4, h + 4, 14, false, true);
        ctx.restore();
    }
}

function drawEnhancedNode(node, parentText) {
    if (!node || !node.bounds) return;

    const [left, top, right, bottom] = node.bounds;
    const width = right - left;
    const height = bottom - top;
    const isFullScreen = width >= phoneWidth - 10 && height >= phoneHeight - 10;

    let nodeText = (node.text || '').trim();
    const isDuplicateText = parentText && nodeText === parentText;
    const isHovered = hoveredSkeletonNode && hoveredSkeletonNode.id === node.id;

    if (!isFullScreen && width > 4 && height > 4) {
        if (node.isClickable) {
            // Actionable button / chip
            ctx.fillStyle = isHovered ? 'rgba(37, 99, 235, 0.35)' : 'rgba(30, 58, 110, 0.22)';
            ctx.strokeStyle = isHovered ? '#60a5fa' : '#3b82f6';
            ctx.lineWidth = isHovered ? 3 : 2;
            roundRect(ctx, left, top, width, height, 14, true, true);
        } else if (node.isEditable) {
            // Input field
            ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
            ctx.strokeStyle = '#F59E0B';
            ctx.lineWidth = 2;
            roundRect(ctx, left, top, width, height, 10, true, true);
        } else if (nodeText.length > 0) {
            // Card or text panel
            ctx.fillStyle = 'rgba(22, 32, 54, 0.25)';
            ctx.strokeStyle = 'rgba(71, 85, 105, 0.2)';
            ctx.lineWidth = 1;
            roundRect(ctx, left, top, width, height, 8, true, true);
        }

        // Switch / Checkbox State Pill
        if (node.isChecked !== undefined && node.className && (node.className.includes('Switch') || node.className.includes('CheckBox'))) {
            const pillW = 64;
            const pillH = 26;
            const pillX = right - pillW - 12;
            const pillY = top + (height - pillH) / 2;
            if (pillW < width && pillH < height) {
                ctx.fillStyle = node.isChecked ? 'rgba(34, 197, 94, 0.85)' : 'rgba(100, 116, 139, 0.6)';
                roundRect(ctx, pillX, pillY, pillW, pillH, 13, true, false);
                ctx.fillStyle = '#ffffff';
                ctx.font = '700 13px "Segoe UI", sans-serif';
                ctx.textBaseline = 'middle';
                ctx.fillText(node.isChecked ? 'ON' : 'OFF', pillX + 18, pillY + pillH / 2);
            }
        }

        // Render clean typography without squish
        const shouldRenderText = node.isClickable ? showBoxLabels : true;
        if (shouldRenderText && nodeText.length > 0 && !isDuplicateText) {
            ctx.fillStyle = node.isClickable ? (isHovered ? '#ffffff' : '#bfdbfe') : (node.isEditable ? '#F59E0B' : '#e2e8f0');
            const maxFont = Math.min(32, Math.max(16, Math.floor(height * 0.42)));
            ctx.font = `600 ${maxFont}px "Segoe UI", "Plus Jakarta Sans", sans-serif`;
            ctx.textBaseline = 'middle';

            const paddingX = 14;
            const textAvailW = width - (paddingX * 2);
            if (textAvailW > 20) {
                drawTruncatedText(ctx, nodeText, left + paddingX, top + height / 2, textAvailW);
            }
        }
    }

    if (node.children && Array.isArray(node.children)) {
        node.children.forEach(child => drawEnhancedNode(child, nodeText || parentText));
    }
}

// ----------------------------------------------------------------------
// Classic Wireframe Engine (Exact Byte-for-Byte Original for 100% Rollback)
// ----------------------------------------------------------------------
function renderSkeletonClassic(tree) {
    ctx.fillStyle = '#0a0e17';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    drawClassicNode(tree, null);
}

function drawClassicNode(node, parentText) {
    if (!node || !node.bounds) return;

    const [left, top, right, bottom] = node.bounds;
    const width = right - left;
    const height = bottom - top;
    const isFullScreen = width >= phoneWidth - 10 && height >= phoneHeight - 10;

    let nodeText = (node.text || '').trim();
    const isDuplicateText = parentText && nodeText === parentText;

    if (!isFullScreen && width > 0 && height > 0) {
        if (node.isClickable) {
            ctx.fillStyle = 'rgba(37, 99, 235, 0.15)';
            ctx.strokeStyle = '#3b82f6';
            ctx.lineWidth = 3;
            roundRect(ctx, left, top, width, height, 12, true, true);
        } else if (node.isEditable) {
            ctx.fillStyle = 'rgba(245, 158, 11, 0.15)';
            ctx.strokeStyle = '#F59E0B';
            ctx.lineWidth = 3;
            roundRect(ctx, left, top, width, height, 8, true, true);
        } else if (nodeText.length > 0) {
            ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
            ctx.lineWidth = 1;
            roundRect(ctx, left, top, width, height, 6, true, true);
        }

        const shouldRenderText = node.isClickable ? showBoxLabels : true;

        if (shouldRenderText && nodeText.length > 0 && !isDuplicateText) {
            ctx.fillStyle = node.isClickable ? '#93c5fd' : (node.isEditable ? '#C4B5FD' : '#e2e8f0');
            const fontSize = Math.max(22, Math.min(36, Math.floor(height * 0.45)));
            ctx.font = `600 ${fontSize}px "Plus Jakarta Sans", sans-serif`;
            ctx.textBaseline = 'middle';
            ctx.fillText(nodeText, left + 14, top + height / 2, width - 20);
        }
    }

    if (node.children && Array.isArray(node.children)) {
        node.children.forEach(child => drawClassicNode(child, nodeText || parentText));
    }
}

function roundRect(ctx, x, y, width, height, radius, fill, stroke) {
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + width - radius, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
    ctx.lineTo(x + width, y + height - radius);
    ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
    ctx.lineTo(x + radius, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
    if (fill) ctx.fill();
    if (stroke) ctx.stroke();
}

// Interactive Neon Hover Outline Tracking
viewport.addEventListener('mousemove', (e) => {
    if (activeMode !== 'skeleton' || !isStreamRunning || !currentSkeletonTree) {
        if (hoveredSkeletonNode) {
            hoveredSkeletonNode = null;
            renderSkeleton(currentSkeletonTree);
        }
        return;
    }

    const coords = getPhoneCoordinates(e);
    const target = findNodeAt(currentSkeletonTree, coords.x, coords.y);

    if (target !== hoveredSkeletonNode) {
        hoveredSkeletonNode = target;
        renderSkeleton(currentSkeletonTree);
    }
});

viewport.addEventListener('mouseleave', () => {
    if (hoveredSkeletonNode) {
        hoveredSkeletonNode = null;
        if (activeMode === 'skeleton' && currentSkeletonTree) {
            renderSkeleton(currentSkeletonTree);
        }
    }
});

// Touch & Mouse Handling for Remote Interaction
function getActiveCanvas() {
    if (activeMode === 'skeleton') {
        return canvas;
    }
    return videoCanvas || canvas;
}

function getPhoneCoordinates(event) {
    const target = getActiveCanvas() || viewport;
    const rect = target.getBoundingClientRect();

    if (rect.width <= 0 || rect.height <= 0) {
        return { x: 0, y: 0, nx: 0, ny: 0 };
    }

    // Normalized coordinates [0.0, 1.0] relative to active canvas bounding box (eliminates 5px border offset)
    const rawNx = (event.clientX - rect.left) / rect.width;
    const rawNy = (event.clientY - rect.top) / rect.height;
    const nx = Math.min(1, Math.max(0, rawNx));
    const ny = Math.min(1, Math.max(0, rawNy));

    const x = Math.round(nx * phoneWidth);
    const y = Math.round(ny * phoneHeight);

    return { x, y, nx, ny };
}

let mouseDownClientX = 0;
let mouseDownClientY = 0;
let dragStartCoords = null;

window.viewerGestureOverlay = window.IntegGestureOverlay
    ? window.IntegGestureOverlay.attach({
        stageEl: viewport,
        theme: 'thunder-yellow-solar',
        isEnabled: () => typeof activeMode === 'undefined' || activeMode !== 'camera'
    })
    : null;

viewport.addEventListener('mousedown', (e) => {
    if (activeMode === 'camera') return; // Suppress touch injection in camera mode
    isMouseDown = true;
    mouseDownClientX = e.clientX;
    mouseDownClientY = e.clientY;
    dragStartCoords = getPhoneCoordinates(e);
    dragStartX = dragStartCoords.x;
    dragStartY = dragStartCoords.y;
    dragStartTime = Date.now();
});

window.addEventListener('mouseup', (e) => {
    if (!isMouseDown) return;
    isMouseDown = false;
    if (activeMode === 'camera') return; // Suppress touch injection in camera mode

    const coords = getPhoneCoordinates(e);
    const clientDeltaX = e.clientX - mouseDownClientX;
    const clientDeltaY = e.clientY - mouseDownClientY;
    // Calculate distance in CSS monitor pixels, not phone coordinates!
    const clientDist = Math.hypot(clientDeltaX, clientDeltaY);
    const duration = Math.max(50, Date.now() - dragStartTime);

    // Standard touch slop: if mouse moved less than 10 CSS pixels, it is a deliberate TAP!
    if (clientDist < 10) {
        sendToGateway({
            action: 'touch_tap',
            x: dragStartX,
            y: dragStartY,
            nx: dragStartCoords ? dragStartCoords.nx : (dragStartX / phoneWidth),
            ny: dragStartCoords ? dragStartCoords.ny : (dragStartY / phoneHeight)
        });
    } else {
        sendToGateway({
            action: 'touch_swipe',
            startX: dragStartX,
            startY: dragStartY,
            endX: coords.x,
            endY: coords.y,
            startNx: dragStartCoords ? dragStartCoords.nx : (dragStartX / phoneWidth),
            startNy: dragStartCoords ? dragStartCoords.ny : (dragStartY / phoneHeight),
            endNx: coords.nx,
            endNy: coords.ny,
            durationMs: Math.min(1000, Math.max(100, duration))
        });
    }
});

// Camera Mode Controls
let isViewerFlipping = false;
let viewerFlipTimeout = null;

if (btnViewerFlipCam) {
    btnViewerFlipCam.addEventListener('click', () => {
        if (isViewerFlipping) return;
        isViewerFlipping = true;
        btnViewerFlipCam.disabled = true;
        const icon = document.getElementById('iconViewerFlip');
        if (icon) icon.classList.add('spin');
        if (lblViewerLens) lblViewerLens.textContent = 'Switching Camera...';

        const targetFacing = isViewerFacingFront ? 'back' : 'front';
        sendToGateway({
            action: 'switch_camera',
            target: targetFacing,
            front: !isViewerFacingFront
        });

        viewerFlipTimeout = setTimeout(() => {
            isViewerFlipping = false;
            btnViewerFlipCam.disabled = false;
            if (icon) icon.classList.remove('spin');
            updateCameraUI();
        }, 6000);
    });
}

if (btnViewerToggleTorch) {
    btnViewerToggleTorch.addEventListener('click', () => {
        sendToGateway({ action: 'toggle_torch' });
    });
}

if (btnViewerSnapshot) {
    btnViewerSnapshot.addEventListener('click', () => {
        if (!videoCanvas) return;
        try {
            const link = document.createElement('a');
            link.download = `integrate-rp-camera-${Date.now()}.jpg`;
            link.href = videoCanvas.toDataURL('image/jpeg', 0.95);
            link.click();
        } catch (err) {
            console.error('Snapshot failed:', err);
        }
    });
}

function updateCameraUI() {
    isViewerFlipping = false;
    if (viewerFlipTimeout) {
        clearTimeout(viewerFlipTimeout);
        viewerFlipTimeout = null;
    }
    if (btnViewerFlipCam) {
        btnViewerFlipCam.disabled = false;
        const icon = document.getElementById('iconViewerFlip');
        if (icon) icon.classList.remove('spin');
    }
    if (lblViewerLens) {
        lblViewerLens.textContent = currentFacingFront ? 'Flip to Rear Camera' : 'Flip to Front Camera';
    }
    if (btnViewerToggleTorch) {
        btnViewerToggleTorch.disabled = currentFacingFront;
        btnViewerToggleTorch.style.opacity = currentFacingFront ? '0.35' : '1';
        btnViewerToggleTorch.title = currentFacingFront ? 'Flashlight unavailable on front lens' : 'Toggle Flashlight';
    }
}

function updateTorchUI() {
    if (lblViewerTorch) {
        lblViewerTorch.textContent = isTorchOn ? 'Flashlight: ON' : 'Flashlight: OFF';
    }
    if (btnViewerToggleTorch) {
        btnViewerToggleTorch.classList.toggle('btn-secondary', isTorchOn);
        btnViewerToggleTorch.classList.toggle('btn-outline', !isTorchOn);
    }
}

// Floating Navigation Controls
document.getElementById('btnPopoutBack').addEventListener('click', () => sendToGateway({ action: 'key_nav', key: 'BACK' }));
document.getElementById('btnPopoutHome').addEventListener('click', () => sendToGateway({ action: 'key_nav', key: 'HOME' }));
document.getElementById('btnPopoutRecents').addEventListener('click', () => sendToGateway({ action: 'key_nav', key: 'RECENTS' }));
document.getElementById('btnPopoutNotif').addEventListener('click', () => sendToGateway({ action: 'key_nav', key: 'NOTIFICATIONS' }));
document.getElementById('btnPopoutLock').addEventListener('click', () => sendToGateway({ action: 'key_nav', key: 'LOCK' }));



// Text Typing
function sendText() {
    if (!textInput) return;
    const val = textInput.value.trim();
    if (!val) return;
    sendToGateway({ action: 'input_text', text: val });
    textInput.value = '';
}

if (btnPopoutSendText) btnPopoutSendText.addEventListener('click', sendText);
if (textInput) {
    textInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') sendText();
    });
}

// Telemetry Refresh
document.getElementById('btnPopoutRefresh').addEventListener('click', () => {
    sendToGateway({ action: 'refresh_telemetry' });
});

function updatePopoutClock() {
    const now = new Date();
    const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    const clockEl = document.getElementById('popoutClock');
    if (clockEl) clockEl.textContent = timeStr;
}
setInterval(updatePopoutClock, 5000);
updatePopoutClock();

// Screen Recording Control (PC-Side Direct MKV Engine)
function startViewerSkeletonCapture() {
    if (viewerSkeletonCaptureTimer) clearInterval(viewerSkeletonCaptureTimer);
    viewerSkeletonCaptureTimer = setInterval(() => {
        if (!isRecording || activeMode !== 'skeleton' || !canvas) {
            stopViewerSkeletonCapture();
            return;
        }
        canvas.toBlob((blob) => {
            if (blob && ws && ws.readyState === WebSocket.OPEN && isRecording && activeMode === 'skeleton') {
                blob.arrayBuffer().then((buf) => {
                    ws.send(buf);
                }).catch(() => {});
            }
        }, 'image/jpeg', 0.85);
    }, 100); // 10 FPS smooth vector rasterization
}

function stopViewerSkeletonCapture() {
    if (viewerSkeletonCaptureTimer) {
        clearInterval(viewerSkeletonCaptureTimer);
        viewerSkeletonCaptureTimer = null;
    }
}

function formatRecordTime(seconds) {
    const m = Math.floor(seconds / 60).toString().padStart(2, '0');
    const s = Math.floor(seconds % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
}

function updateRecordingUI(recording) {
    const btnToggleRecord = document.getElementById('btnToggleRecord');
    const recordBtnText = document.getElementById('recordBtnText');
    const timerBadge = document.getElementById('recordingTimerBadge');
    const viewportBadge = document.getElementById('viewportRecBadge');

    if (btnToggleRecord) {
        btnToggleRecord.classList.toggle('recording', recording);
    }
    if (recordBtnText) {
        recordBtnText.textContent = recording ? 'Stop Recording' : 'Record Screen';
    }
    if (timerBadge) {
        timerBadge.style.display = recording ? 'flex' : 'none';
    }
    if (viewportBadge) {
        viewportBadge.style.display = recording ? 'flex' : 'none';
    }
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
    }

    if (recording && activeMode === 'skeleton') {
        startViewerSkeletonCapture();
    } else if (!recording) {
        stopViewerSkeletonCapture();
    }
}

function startRecording() {
    sendToGateway({ action: 'start_recording', deviceId: targetDeviceId || null });
}

function stopRecording() {
    sendToGateway({ action: 'stop_recording', deviceId: targetDeviceId || null });
}

let recToastHideTimer = null;

function showRecordingToast(filename, sizeMb, filePath) {
    const toast = document.getElementById('recToast');
    const toastTitle = document.getElementById('recToastTitle');
    const toastDesc = document.getElementById('recToastDesc');
    const btnOpenFolder = document.getElementById('btnRecToastOpenFolder');
    const btnPreview = document.getElementById('btnRecToastPreview');
    const btnClose = document.getElementById('btnRecToastClose');

    if (toastTitle) toastTitle.textContent = 'Recording Saved (MKV)';
    if (toastDesc) toastDesc.textContent = `${filename} (${sizeMb})`;

    if (btnOpenFolder) {
        btnOpenFolder.onclick = () => {
            fetch('/api/recordings/open', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ filePath })
            }).catch(() => {});
        };
    }

    if (btnPreview) {
        btnPreview.textContent = 'Download';
        btnPreview.onclick = () => {
            const a = document.createElement('a');
            a.href = `/api/recordings/download/${encodeURIComponent(filename)}`;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
        };
    }

    if (btnClose) {
        btnClose.onclick = () => {
            if (recToastHideTimer) clearTimeout(recToastHideTimer);
            if (toast) toast.style.display = 'none';
        };
    }

    if (toast) {
        if (recToastHideTimer) clearTimeout(recToastHideTimer);
        toast.style.display = 'flex';
        if (window.lucide && typeof window.lucide.createIcons === 'function') {
            window.lucide.createIcons();
        }
        recToastHideTimer = setTimeout(() => {
            if (toast) toast.style.display = 'none';
        }, 12000);
    }
}

function openPreviewModal(blobUrl, filename, sizeMb) {
    const modal = document.getElementById('recPreviewModal');
    const video = document.getElementById('recPreviewVideo');
    const title = document.getElementById('recPreviewTitle');
    const info = document.getElementById('recPreviewInfo');
    const btnDownloadAgain = document.getElementById('btnRecPreviewDownloadAgain');
    const btnClose = document.getElementById('btnRecPreviewClose');

    if (title) title.textContent = filename;
    if (info) info.textContent = `Size: ${sizeMb}`;
    if (video) {
        video.src = blobUrl;
        video.play().catch(() => {});
    }

    if (btnDownloadAgain) {
        btnDownloadAgain.onclick = () => {
            const a = document.createElement('a');
            a.href = blobUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
        };
    }

    const closeModal = () => {
        if (video) {
            video.pause();
            video.removeAttribute('src');
        }
        if (modal) modal.style.display = 'none';
    };

    if (btnClose) btnClose.onclick = closeModal;
    if (modal) {
        modal.onclick = (e) => {
            if (e.target === modal) closeModal();
        };
        modal.style.display = 'flex';
    }
}

// Screen Blackout 1-Click Toggle
let isViewerBlackoutActive = false;

function toggleViewerBlackout() {
    isViewerBlackoutActive = !isViewerBlackoutActive;
    updateViewerBlackoutUI();
    sendToGateway({
        action: 'set_screen_black',
        enabled: isViewerBlackoutActive,
        lockTouches: true
    });
}

function updateViewerBlackoutUI() {
    const btn = document.getElementById('btnToggleBlackout');
    const text = document.getElementById('blackoutStatusText');
    const icon = document.getElementById('blackoutStatusIcon');
    if (!btn) return;
    if (isViewerBlackoutActive) {
        btn.classList.add('active');
        if (text) text.textContent = 'Black Screen: ON';
        if (icon) icon.innerHTML = '<i data-lucide="eye" class="ui-icon-sm"></i>';
    } else {
        btn.classList.remove('active');
        if (text) text.textContent = 'Black Screen: OFF';
        if (icon) icon.innerHTML = '<i data-lucide="eye-off" class="ui-icon-sm"></i>';
    }
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
    }
}

const btnToggleBlackout = document.getElementById('btnToggleBlackout');
if (btnToggleBlackout) {
    btnToggleBlackout.addEventListener('click', toggleViewerBlackout);
}

// Bind recording buttons
const btnToggleRecord = document.getElementById('btnToggleRecord');
if (btnToggleRecord) {
    btnToggleRecord.addEventListener('click', () => {
        if (isRecording) {
            stopRecording();
        } else {
            startRecording();
        }
    });
}

const viewportRecBadge = document.getElementById('viewportRecBadge');
if (viewportRecBadge) {
    viewportRecBadge.addEventListener('click', () => {
        if (isRecording) {
            stopRecording();
        }
    });
}

window.addEventListener('beforeunload', () => {
    if (isRecording) {
        stopRecording();
    }
});

if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
}

initWebSocket();
