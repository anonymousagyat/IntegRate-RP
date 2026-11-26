const express = require('express');
const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const path = require('path');
const cors = require('cors');
const fs = require('fs');
const child_process = require('child_process');
const readline = require('readline');
const os = require('os');
const crypto = require('crypto');
const dgram = require('dgram');
const dns = require('dns');
const net = require('net');
let QRCode = null;
try { QRCode = require('qrcode'); } catch (_) {}
try { dns.setDefaultResultOrder('ipv4first'); } catch (_) {}

// Pure Multi-Network & Cloudflare WebSocket Architecture (Integ®ate-RP)
console.log('[Integ®ate-RP] Initializing Unified PC-to-Phone Controller Engine...');

const app = express();
app.use(cors());
app.use(express.json());

// Serve luxury unified command center at root
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use(express.static(path.join(__dirname, 'public')));

const PORT = 2018;
const server = http.createServer(app);

// Dedicated PC-Side Screen Recording Engine (Direct MKV)
const { MkvWriter } = require('./mkv-writer');
const WavWriter = require('./wav-writer');
const recordingsDir = path.join(__dirname, 'recordings');
if (!fs.existsSync(recordingsDir)) {
    try { fs.mkdirSync(recordingsDir, { recursive: true }); } catch (_) {}
}
let activeMkvWriter = null;
let recordingProgressTimer = null;
let recordingStartTime = 0;
let lastRecordedFileStats = null;

// Dedicated PC-Side Microphone Audio Recording Engine (Direct 16kHz WAV)
let activeWavWriter = null;
let micRecordingProgressTimer = null;
let micRecordingStartTime = 0;
let lastRecordedMicStats = null;

// Dedicated PC-Side Camera Video Recording Engine (Direct MJPEG MKV)
let activeCameraMkvWriter = null;
let cameraRecordingProgressTimer = null;
let cameraRecordingStartTime = 0;
let lastCameraRecordingStats = null;
let lastKnownCameraWidth = 1280;
let lastKnownCameraHeight = 720;

// WebSocket server for the local browser frontend
const wssBrowser = new WebSocket.Server({ noServer: true });

// WebSocket server for Phone Remote via Cloudflare Quick Tunnel
const wssPhone = new WebSocket.Server({ noServer: true });
let activePhoneWs = null;
let preferredActiveDeviceId = null;
const connectedPhones = new Map(); // Active connected sessions: deviceId -> { ws, name, model, ip, isLan, rtt, telemetry }

// Persistent Fleet Registry: Keeps all devices that have connected at least once
const FLEET_REGISTRY_PATH = path.join(__dirname, 'fleet_registry.json');
let knownDeviceRegistry = new Map(); // deviceId -> { id, name, model, ip, isLan, rtt, telemetry, lastSeen }

function loadFleetRegistry() {
    try {
        if (fs.existsSync(FLEET_REGISTRY_PATH)) {
            const raw = fs.readFileSync(FLEET_REGISTRY_PATH, 'utf8');
            const list = JSON.parse(raw);
            if (Array.isArray(list)) {
                for (const item of list) {
                    if (item && item.id && !item.id.includes('test_probe') && !item.name.includes('Test Probe')) {
                        knownDeviceRegistry.set(item.id, item);
                    }
                }
                console.log(`[Fleet] Loaded ${knownDeviceRegistry.size} persistent device(s) from registry.`);
            }
        }
    } catch (err) {
        console.warn('[Fleet] Could not load fleet_registry.json:', err.message);
    }
}

function saveFleetRegistry() {
    try {
        const list = Array.from(knownDeviceRegistry.values());
        fs.writeFileSync(FLEET_REGISTRY_PATH, JSON.stringify(list, null, 2), 'utf8');
    } catch (err) {
        console.warn('[Fleet] Could not save fleet_registry.json:', err.message);
    }
}

loadFleetRegistry();

// Persistent Blocked Devices Registry: keyed by canonical blockId, matched by complete hardware/OS identity
const BLOCKED_DEVICES_PATH = path.join(__dirname, 'blocked_devices.json');
let blockedDevices = new Map(); // blockId -> identity record

function loadBlockedDevices() {
    try {
        if (fs.existsSync(BLOCKED_DEVICES_PATH)) {
            const raw = fs.readFileSync(BLOCKED_DEVICES_PATH, 'utf8');
            const list = JSON.parse(raw);
            if (Array.isArray(list)) {
                for (const item of list) {
                    if (item && item.blockId) {
                        blockedDevices.set(item.blockId, item);
                    }
                }
                console.log(`[Security] Loaded ${blockedDevices.size} blocked device identity rule(s).`);
            }
        }
    } catch (err) {
        console.warn('[Security] Could not load blocked_devices.json:', err.message);
    }
}

function saveBlockedDevices() {
    try {
        const list = Array.from(blockedDevices.values());
        fs.writeFileSync(BLOCKED_DEVICES_PATH, JSON.stringify(list, null, 2), 'utf8');
    } catch (err) {
        console.warn('[Security] Could not save blocked_devices.json:', err.message);
    }
}

function getBlockedDevicesList() {
    return Array.from(blockedDevices.values()).sort((a, b) => (b.blockedAt || 0) - (a.blockedAt || 0));
}

function broadcastBlockedDevices() {
    broadcastToBrowsers({
        type: 'blocked_devices_update',
        blockedDevices: getBlockedDevicesList()
    });
}

function normStr(v) {
    return (v === undefined || v === null) ? '' : String(v).trim();
}

function extractDeviceIdentity(msg, cleanIp) {
    const nested = (msg && typeof msg.identity === 'object' && msg.identity) ? msg.identity : {};
    const androidId = normStr(msg.androidId || nested.androidId);
    const installUuid = normStr(msg.installUuid || nested.installUuid);
    const manufacturer = normStr(msg.manufacturer || nested.manufacturer || (msg.telemetry && msg.telemetry.manufacturer));
    const brand = normStr(msg.brand || nested.brand);
    const model = normStr(msg.model || nested.model || (msg.telemetry && msg.telemetry.model) || msg.deviceName);
    const device = normStr(msg.device || nested.device);
    const hardware = normStr(msg.hardware || nested.hardware);
    const product = normStr(msg.product || nested.product);
    const board = normStr(msg.board || nested.board);
    const fingerprint = normStr(msg.fingerprint || nested.fingerprint);
    const androidRelease = normStr(msg.androidRelease || nested.androidRelease || (msg.telemetry && msg.telemetry.androidVersion));
    const sdkInt = msg.sdkInt || nested.sdkInt || (msg.telemetry && msg.telemetry.apiLevel) || null;
    const deviceName = normStr(msg.deviceName || (manufacturer && model ? `${manufacturer} ${model}` : model));
    let identitySignature = normStr(msg.identitySignature || nested.identitySignature);
    if (!identitySignature && (androidId || fingerprint || hardware || device)) {
        const raw = `${androidId}|${manufacturer}|${brand}|${model}|${device}|${hardware}|${fingerprint}`;
        identitySignature = crypto.createHash('sha256').update(raw).digest('hex');
    }
    const hardwareId = normStr(msg.hardwareId || msg.uniqueId || nested.hardwareId) ||
        (identitySignature ? ('hw_' + (androidId ? `${androidId}_${identitySignature.slice(0, 8)}` : identitySignature.slice(0, 16))) : '');

    return {
        hardwareId,
        androidId,
        installUuid,
        identitySignature,
        manufacturer,
        brand,
        model,
        device,
        hardware,
        product,
        board,
        fingerprint,
        androidRelease,
        sdkInt,
        deviceName,
        lastIp: normStr(msg.lanIp || cleanIp)
    };
}

function resolveCanonicalDeviceId(msg, identity) {
    const devName = identity.deviceName || identity.model || 'Android Device';
    const devSlug = devName.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/^_+|_+$/g, '') || 'device';
    const baseId = 'dev_' + devSlug;

    if (msg.deviceId && typeof msg.deviceId === 'string') return msg.deviceId.trim();

    if (identity.androidId) {
        // Check if an existing registry entry already claimed this exact androidId
        for (const [id, reg] of knownDeviceRegistry.entries()) {
            if (reg && reg.identity && reg.identity.androidId === identity.androidId) {
                return id;
            }
        }
        // Seamless migration: claim baseId if unclaimed or previously legacy without androidId
        const existingBase = knownDeviceRegistry.get(baseId);
        if (!existingBase || !existingBase.identity || !existingBase.identity.androidId || existingBase.identity.androidId === identity.androidId) {
            return baseId;
        }
        // Distinct physical unit of the same phone model: disambiguate cleanly
        return `${baseId}_${identity.androidId.slice(0, 6).toLowerCase()}`;
    }

    return baseId;
}

function findBlockedRecord(incoming, candidateDeviceId) {
    for (const rec of blockedDevices.values()) {
        const bId = rec.identity || rec;
        // 1. Authoritative hardware / OS identity checks (IP-independent)
        if (bId.identitySignature && incoming.identitySignature && bId.identitySignature === incoming.identitySignature) {
            return rec;
        }
        if (bId.androidId && incoming.androidId && bId.androidId === incoming.androidId) {
            return rec;
        }
        if (bId.hardwareId && incoming.hardwareId && bId.hardwareId === incoming.hardwareId) {
            return rec;
        }
        if (bId.installUuid && incoming.installUuid && bId.installUuid === incoming.installUuid) {
            return rec;
        }
        if (bId.fingerprint && incoming.fingerprint && bId.fingerprint === incoming.fingerprint &&
            (!bId.device || !incoming.device || bId.device === incoming.device)) {
            return rec;
        }

        // 2. Legacy pre-update APK fallback (only if neither presents conflicting androidIds)
        const hasConflictingAndroidId = !!(bId.androidId && incoming.androidId && bId.androidId !== incoming.androidId);
        if (!hasConflictingAndroidId) {
            if (rec.deviceId && candidateDeviceId && rec.deviceId === candidateDeviceId && (!bId.androidId || !incoming.androidId)) {
                return rec;
            }
            const sameModel = !!(rec.model && incoming.model && rec.model.toLowerCase() === incoming.model.toLowerCase());
            const sameName = !!(rec.name && incoming.deviceName && rec.name.toLowerCase() === incoming.deviceName.toLowerCase());
            if ((!bId.androidId || !incoming.androidId) && sameModel && sameName) {
                return rec;
            }
        }
    }
    return null;
}

function disconnectAndCleanDevice(deviceId, opts = {}) {
    if (!deviceId) return;
    const { closeCode = 1000, closeReason = 'Removed from fleet', blockedPayload = null } = opts;
    const socketsToClose = new Set();

    const mapped = connectedPhones.get(deviceId);
    if (mapped && mapped.ws) socketsToClose.add(mapped.ws);
    for (const client of wssPhone.clients) {
        if (client.deviceId === deviceId) socketsToClose.add(client);
    }

    const wasActiveTarget = !!(activePhoneWs && (socketsToClose.has(activePhoneWs) || activePhoneWs.deviceId === deviceId));
    if (preferredActiveDeviceId === deviceId) {
        preferredActiveDeviceId = null;
    }

    connectedPhones.delete(deviceId);
    knownDeviceRegistry.delete(deviceId);
    deviceNotifications.delete(deviceId);
    deviceMacros.delete(deviceId);
    saveFleetRegistry();

    for (const sock of socketsToClose) {
        sock._removedOrBlocked = true;
        sock.isAuthenticated = false;
        if (blockedPayload && sock.readyState === WebSocket.OPEN) {
            try { sock.send(JSON.stringify(blockedPayload)); } catch (_) {}
        }
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
            try { sock.close(closeCode, closeReason); } catch (_) {}
        }
    }

    if (wasActiveTarget) {
        let nextWs = null;
        for (const dev of connectedPhones.values()) {
            if (dev.ws && dev.ws.readyState === WebSocket.OPEN) {
                nextWs = dev.ws;
                break;
            }
        }
        if (nextWs) {
            activePhoneWs = nextWs;
            connectionState = 'CONNECTED';
            broadcastToBrowsers({
                type: 'status_change',
                state: 'CONNECTED',
                phoneConfig: { ...getSafePhoneConfig(), ip: nextWs.deviceIp, isTunnel: !nextWs.isLan }
            });
        } else {
            activePhoneWs = null;
            connectionState = 'DISCONNECTED';
            if (activeMkvWriter) stopServerRecording();
            if (activeWavWriter) stopServerMicRecording();
            if (activeCameraMkvWriter) stopServerCameraRecording();
            scheduleNextPoll();
            broadcastToBrowsers({
                type: 'status_change',
                state: connectionState,
                phoneConfig: getSafePhoneConfig()
            });
        }
    }
    broadcastFleetUpdate();
}

loadBlockedDevices();

// Device Notifications Store: deviceId -> Array<NotificationItem>
const deviceNotifications = new Map();

function addDeviceNotification(deviceId, notif) {
    if (!deviceId) return null;
    if (!deviceNotifications.has(deviceId)) {
        deviceNotifications.set(deviceId, []);
    }
    const list = deviceNotifications.get(deviceId);
    const item = {
        id: notif.id || ('notif_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5)),
        deviceId: deviceId,
        packageName: notif.packageName || notif.package || 'com.android.system',
        title: notif.title || 'Notification',
        body: notif.body || notif.text || notif.message || '',
        subText: notif.subText || '',
        timestamp: notif.timestamp || Date.now(),
        read: false
    };
    list.unshift(item);
    if (list.length > 50) list.pop();
    return item;
}

function getDeviceNotifications(deviceId) {
    if (!deviceId) return [];
    return deviceNotifications.get(deviceId) || [];
}

// Phone-Resident Macros Cache: deviceId -> Array<SavedMacro>
const deviceMacros = new Map();

function getDeviceMacros(deviceId) {
    if (!deviceId) return [];
    return deviceMacros.get(deviceId) || [];
}

// Active Phone File Downloads Map (downloadId -> { req, res, fileName, isInline, timer, targetWs, totalSize })
const activePhoneFileDownloads = new Map();

// Downloads History Store
const DOWNLOADS_HISTORY_PATH = path.join(__dirname, 'downloads_history.json');
let downloadsHistory = [];

function loadDownloadsHistory() {
    try {
        if (fs.existsSync(DOWNLOADS_HISTORY_PATH)) {
            const raw = fs.readFileSync(DOWNLOADS_HISTORY_PATH, 'utf8');
            const list = JSON.parse(raw);
            if (Array.isArray(list)) downloadsHistory = list;
        }
    } catch (_) {}
}

function saveDownloadsHistory() {
    try {
        fs.writeFileSync(DOWNLOADS_HISTORY_PATH, JSON.stringify(downloadsHistory.slice(0, 200), null, 2), 'utf8');
    } catch (_) {}
}

function recordDownloadHistory(item) {
    if (!item || !item.name) return;
    const entry = {
        id: 'dl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
        name: item.name,
        path: item.path || '',
        size: item.size || 0,
        timestamp: Date.now(),
        type: 'download'
    };
    downloadsHistory.unshift(entry);
    if (downloadsHistory.length > 200) downloadsHistory.pop();
    saveDownloadsHistory();
    broadcastToBrowsers({ type: 'download_history_updated', item: entry });
    return entry;
}

loadDownloadsHistory();
const MIME_TYPES = {
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'png': 'image/png',
    'gif': 'image/gif',
    'webp': 'image/webp',
    'bmp': 'image/bmp',
    'svg': 'image/svg+xml',
    'mp4': 'video/mp4',
    'mkv': 'video/x-matroska',
    'webm': 'video/webm',
    'mp3': 'audio/mpeg',
    'wav': 'audio/wav',
    'm4a': 'audio/mp4',
    'aac': 'audio/aac',
    'flac': 'audio/flac',
    'ogg': 'audio/ogg',
    'pdf': 'application/pdf',
    'apk': 'application/vnd.android.package-archive',
    'txt': 'text/plain',
    'json': 'application/json'
};

// Tunnel / Network Configuration & State
const toolsDir = path.join(__dirname, 'tools');
const localCloudflaredBinary = path.join(toolsDir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
let cloudflaredProc = null;
let cloudflaredDownloadInProgress = false;
let activeTunnelUrl = null;
let isShuttingDown = false;

const configFilePath = path.join(__dirname, 'config.json');

const VALID_NETWORK_MODES = new Set([
    'cloudflare_quick',
    'cloudflare_named',
    'tailscale',
    'lan',
    'custom_url',
    'usb_adb'
]);

function generateRandomPin() {
    return String(crypto.randomInt(100000, 1000000));
}

function generateRandomToken(prefix = 'integrate_tok_') {
    return prefix + crypto.randomBytes(16).toString('hex');
}

function sanitizeHostInput(raw) {
    if (!raw || typeof raw !== 'string') return '';
    return raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

function normalizeUrlInput(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let s = raw.trim().replace(/\/+$/, '');
    if (!s) return '';
    if (!/^(https?|wss?):\/\//i.test(s)) {
        s = (/^(127\.|10\.|192\.168\.|100\.|localhost)/i.test(s) ? 'http://' : 'https://') + s;
    }
    return s;
}

function isLocalRequest(req) {
    const remoteIp = (req && req.socket && req.socket.remoteAddress) || '';
    return remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
}

// Persistent configuration state
let phoneConfig = {
    setupCompleted: false,
    ownerName: '',
    controllerTitle: 'Integ®ate-RP',
    ip: '',
    port: 2019,
    token: '',
    deviceToken: '',
    pairingPin: '',
    fps: 30,
    networkMode: 'cloudflare_quick',
    customPublicUrl: '',
    cloudflareTunnelToken: '',
    tailscaleHost: '',
    lanIpOverride: '',
    signalHost: process.env.SIGNAL_HOST || '',
    firebaseDbHost: process.env.FIREBASE_DB_HOST || ''
};

function loadSavedConfig() {
    let existed = false;
    try {
        if (fs.existsSync(configFilePath)) {
            existed = true;
            const raw = fs.readFileSync(configFilePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (typeof parsed.setupCompleted === 'boolean') phoneConfig.setupCompleted = parsed.setupCompleted;
            if (typeof parsed.ownerName === 'string') phoneConfig.ownerName = parsed.ownerName.trim();
            if (typeof parsed.controllerTitle === 'string' && parsed.controllerTitle.trim()) {
                phoneConfig.controllerTitle = parsed.controllerTitle.trim();
            }
            if (parsed.phoneIp) phoneConfig.ip = parsed.phoneIp;
            if (parsed.phonePort) phoneConfig.port = Number(parsed.phonePort) || 2019;
            if (parsed.token) phoneConfig.token = parsed.token;
            if (parsed.deviceToken) phoneConfig.deviceToken = parsed.deviceToken;
            if (parsed.pairingPin) phoneConfig.pairingPin = String(parsed.pairingPin).replace(/\D/g, '').slice(0, 6);
            if (parsed.fps) phoneConfig.fps = parsed.fps;
            if (parsed.networkMode && VALID_NETWORK_MODES.has(parsed.networkMode)) {
                phoneConfig.networkMode = parsed.networkMode;
            }
            if (typeof parsed.customPublicUrl === 'string') phoneConfig.customPublicUrl = normalizeUrlInput(parsed.customPublicUrl);
            if (typeof parsed.cloudflareTunnelToken === 'string') phoneConfig.cloudflareTunnelToken = parsed.cloudflareTunnelToken.trim();
            if (typeof parsed.tailscaleHost === 'string') phoneConfig.tailscaleHost = parsed.tailscaleHost.trim();
            if (typeof parsed.lanIpOverride === 'string') phoneConfig.lanIpOverride = parsed.lanIpOverride.trim();
            if (typeof parsed.signalHost === 'string') phoneConfig.signalHost = sanitizeHostInput(parsed.signalHost);
            if (typeof parsed.firebaseDbHost === 'string') phoneConfig.firebaseDbHost = sanitizeHostInput(parsed.firebaseDbHost);
        }
    } catch (_) {}

    if (!phoneConfig.token) {
        phoneConfig.token = generateRandomToken('rp_');
    }
    if (!phoneConfig.deviceToken) {
        phoneConfig.deviceToken = generateRandomToken('integrate_tok_');
    }
    if (!phoneConfig.pairingPin || phoneConfig.pairingPin.length !== 6) {
        phoneConfig.pairingPin = generateRandomPin();
    }
    phoneConfig.fps = 30;
    if (existed) {
        saveConfig();
    }
}

function saveConfig() {
    try {
        fs.writeFileSync(configFilePath, JSON.stringify({
            setupCompleted: !!phoneConfig.setupCompleted,
            ownerName: phoneConfig.ownerName || '',
            controllerTitle: phoneConfig.controllerTitle || 'Integ®ate-RP',
            phoneIp: phoneConfig.ip || '',
            phonePort: phoneConfig.port || 2019,
            token: phoneConfig.token,
            deviceToken: phoneConfig.deviceToken,
            pairingPin: phoneConfig.pairingPin,
            fps: phoneConfig.fps,
            networkMode: phoneConfig.networkMode || 'cloudflare_quick',
            customPublicUrl: phoneConfig.customPublicUrl || '',
            cloudflareTunnelToken: phoneConfig.cloudflareTunnelToken || '',
            tailscaleHost: phoneConfig.tailscaleHost || '',
            lanIpOverride: phoneConfig.lanIpOverride || '',
            signalHost: phoneConfig.signalHost || '',
            firebaseDbHost: phoneConfig.firebaseDbHost || ''
        }, null, 2), 'utf8');
    } catch (_) {}
}

loadSavedConfig();

let connectionState = 'DISCONNECTED'; // DISCONNECTED, CONNECTING, CONNECTED
let phoneSocket = null;
let telemetryCache = null;
let lastTelemetryTime = null;
let currentMode = 'idle'; // 'idle', 'skeleton', 'video', 'silent', 'camera'
let streamQuality = { fps: 30, bitrateKbps: 2000, idleThrottling: true };
let currentSkeletonTree = null;
let lastSkeletonErrorMsg = '';
let lastSkeletonErrorLogTime = 0;
let smsHistoryCache = [];
let contactsCache = [];
let phoneScreenWidth = 1080;
let phoneScreenHeight = 2400;
let isPhoneRinging = false;
let locationCache = null;

// =====================================================
// Dynamic Matchmaker, Multi-Network & Signal Broker
// =====================================================
function getSignalHost() {
    return sanitizeHostInput(phoneConfig.signalHost || process.env.SIGNAL_HOST || '');
}

function getFirebaseDbHost() {
    return sanitizeHostInput(phoneConfig.firebaseDbHost || process.env.FIREBASE_DB_HOST || '');
}

function getAllNetworkInterfaces() {
    const interfaces = os.networkInterfaces();
    const lan = [];
    const tailscale = [];
    const vpn = [];
    for (const name of Object.keys(interfaces)) {
        const lower = name.toLowerCase();
        if (lower.includes('vethernet') || lower.includes('wsl') || lower.includes('hyper-v') || lower.includes('vmware') || lower.includes('virtualbox')) {
            continue;
        }
        for (const iface of interfaces[name]) {
            if (iface.family !== 'IPv4' || iface.internal || iface.address.startsWith('169.254.')) continue;
            const parts = iface.address.split('.').map(Number);
            const isCgnat100 = parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
            if (lower.includes('tailscale') || isCgnat100) {
                tailscale.push({ name, ip: iface.address });
            } else if (lower.includes('zerotier') || lower.includes('wireguard') || lower.includes('wg') || lower.includes('netbird') || lower.includes('tun') || lower.includes('tap') || lower.includes('vpn')) {
                vpn.push({ name, ip: iface.address });
            } else {
                lan.push({ name, ip: iface.address });
            }
        }
    }
    return { lan, tailscale, vpn };
}

function resolveCloudflaredCommand() {
    if (fs.existsSync(localCloudflaredBinary)) {
        return { found: true, command: localCloudflaredBinary, source: 'bundled' };
    }
    try {
        const checker = process.platform === 'win32' ? 'where cloudflared' : 'which cloudflared';
        const out = child_process.execSync(checker, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
        if (out) {
            const firstLine = out.split(/\r?\n/)[0].trim();
            if (firstLine) {
                return { found: true, command: firstLine, source: 'system' };
            }
        }
    } catch (_) {}
    return { found: false, command: null, source: 'none' };
}

function getEffectiveConnectUrl() {
    const mode = phoneConfig.networkMode || 'cloudflare_quick';
    const nets = getAllNetworkInterfaces();
    if (mode === 'cloudflare_quick') {
        return activeTunnelUrl || '';
    }
    if (mode === 'cloudflare_named' || mode === 'custom_url') {
        return phoneConfig.customPublicUrl || activeTunnelUrl || '';
    }
    if (mode === 'tailscale') {
        const host = (phoneConfig.tailscaleHost || (nets.tailscale[0] && nets.tailscale[0].ip) || (nets.vpn[0] && nets.vpn[0].ip) || '').trim();
        if (!host) return '';
        if (/^(https?|wss?):\/\//i.test(host)) return host.replace(/\/+$/, '');
        return host.includes(':') ? `http://${host}` : `http://${host}:${PORT}`;
    }
    if (mode === 'lan') {
        const ip = (phoneConfig.lanIpOverride || (nets.lan[0] && nets.lan[0].ip) || '').trim();
        if (!ip) return '';
        return ip.includes(':') ? `http://${ip}` : `http://${ip}:${PORT}`;
    }
    if (mode === 'usb_adb') {
        return `http://127.0.0.1:${PORT}`;
    }
    return activeTunnelUrl || '';
}

function buildPairingQrPayload(includeSecrets = true) {
    const url = getEffectiveConnectUrl();
    const signalHost = getSignalHost();
    const firebaseDbHost = getFirebaseDbHost();
    const payload = {
        app: 'integrate-rp',
        v: 1,
        url: url || '',
        pin: includeSecrets ? phoneConfig.pairingPin : '',
        pcName: phoneConfig.controllerTitle || os.hostname(),
        mode: phoneConfig.networkMode || 'cloudflare_quick'
    };
    if (signalHost) payload.signalHost = signalHost;
    if (firebaseDbHost) payload.firebaseDbHost = firebaseDbHost;
    return JSON.stringify(payload);
}

function buildSetupStateSnapshot(includeSecrets = false) {
    const nets = getAllNetworkInterfaces();
    const cf = resolveCloudflaredCommand();
    const effectiveConnectUrl = getEffectiveConnectUrl();
    return {
        setupCompleted: !!phoneConfig.setupCompleted,
        ownerName: phoneConfig.ownerName || '',
        controllerTitle: phoneConfig.controllerTitle || 'Integ®ate-RP',
        pcName: os.hostname(),
        port: PORT,
        networkMode: phoneConfig.networkMode || 'cloudflare_quick',
        pairingPin: includeSecrets ? phoneConfig.pairingPin : '******',
        deviceToken: includeSecrets ? phoneConfig.deviceToken : undefined,
        customPublicUrl: phoneConfig.customPublicUrl || '',
        hasCloudflareTunnelToken: !!(phoneConfig.cloudflareTunnelToken && phoneConfig.cloudflareTunnelToken.trim()),
        tailscaleHost: phoneConfig.tailscaleHost || '',
        lanIpOverride: phoneConfig.lanIpOverride || '',
        signalHost: getSignalHost(),
        firebaseDbHost: getFirebaseDbHost(),
        activeTunnelUrl: activeTunnelUrl || '',
        effectiveConnectUrl,
        hasCloudflared: cf.found,
        cloudflaredSource: cf.source,
        cloudflaredDownloading: cloudflaredDownloadInProgress,
        detectedNetwork: nets,
        qrPayload: includeSecrets ? buildPairingQrPayload(true) : null
    };
}

function getSafePhoneConfig() {
    return {
        setupCompleted: !!phoneConfig.setupCompleted,
        ownerName: phoneConfig.ownerName || '',
        controllerTitle: phoneConfig.controllerTitle || 'Integ®ate-RP',
        ip: phoneConfig.ip || '',
        lanIp: phoneConfig.lanIp || '',
        port: phoneConfig.port || 2019,
        pairingPin: phoneConfig.pairingPin,
        fps: phoneConfig.fps,
        networkMode: phoneConfig.networkMode || 'cloudflare_quick',
        customPublicUrl: phoneConfig.customPublicUrl || '',
        tailscaleHost: phoneConfig.tailscaleHost || '',
        lanIpOverride: phoneConfig.lanIpOverride || '',
        signalHost: getSignalHost(),
        firebaseDbHost: getFirebaseDbHost(),
        hasCloudflareTunnelToken: !!(phoneConfig.cloudflareTunnelToken && phoneConfig.cloudflareTunnelToken.trim()),
        deviceName: phoneConfig.deviceName || ''
    };
}

function getFallbackDeviceId() {
    if (activePhoneWs && activePhoneWs.deviceId) return activePhoneWs.deviceId;
    if (preferredActiveDeviceId) return preferredActiveDeviceId;
    const fleet = getFleetList();
    return (fleet && fleet.length > 0) ? fleet[0].id : null;
}

let signalPollTimer = null;
let tunnelHeartbeatTimer = null;
let wsKeepaliveTimer = null;
let isPollInProgress = false;

function publishToFirebase(packet) {
    const firebaseDbHost = getFirebaseDbHost();
    if (!firebaseDbHost) return;
    try {
        const payload = JSON.stringify(packet);
        const req = https.request({
            hostname: firebaseDbHost,
            port: 443,
            path: `/pins/testcnnct_${phoneConfig.pairingPin}.json`,
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            }
        }, (res) => {
            if (res.statusCode >= 200 && res.statusCode < 300) {
                console.log(`[Firebase Relay] ✅ Successfully mapped WAN tunnel URL for PIN ${phoneConfig.pairingPin}`);
            } else {
                console.warn(`[Firebase Relay] Notice: HTTP ${res.statusCode} while publishing tunnel`);
            }
            res.resume();
        });
        req.on('error', (err) => {
            console.error('[Firebase Relay] Notice on publishing:', err.message);
        });
        req.write(payload);
        req.end();
    } catch (err) {
        console.error('[Firebase Relay] Exception:', err.message);
    }
}

function postSignalMessage(targetRole, data) {
    const signalHost = getSignalHost();
    if (!signalHost) return;
    try {
        const payload = JSON.stringify(data);
        const req = https.request({
            hostname: signalHost,
            port: 443,
            path: `/sig/testcnnct_${phoneConfig.pairingPin}/${targetRole}`,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            }
        }, (res) => {
            res.resume();
        });
        req.on('error', (err) => {
            console.error(`[Signal Broker] Notice on dispatch '${data.type}':`, err.message);
        });
        req.write(payload);
        req.end();
    } catch (err) {
        console.error('[Signal Broker] postSignalMessage error:', err.message);
    }
}

let lastPublishedTime = 0;
let lastPublishedUrl = null;

function publishTunnelToBroker(force = false) {
    const effectiveUrl = activeTunnelUrl || ((phoneConfig.networkMode === 'cloudflare_named' || phoneConfig.networkMode === 'custom_url' || phoneConfig.networkMode === 'tailscale') ? getEffectiveConnectUrl() : '');
    if (!effectiveUrl) return;
    if (!getFirebaseDbHost() && !getSignalHost()) return;
    const now = Date.now();
    const minInterval = force ? 1000 : 25000;
    if (!force && effectiveUrl === lastPublishedUrl && (now - lastPublishedTime < minInterval)) {
        return; // Throttled to conserve broker quota and avoid duplicate writes
    }
    lastPublishedTime = now;
    lastPublishedUrl = effectiveUrl;

    const packet = {
        type: "tunnel_ready",
        url: effectiveUrl,
        pairingPin: phoneConfig.pairingPin,
        deviceToken: phoneConfig.deviceToken,
        pcName: phoneConfig.controllerTitle || os.hostname(),
        fps: 30,
        updatedAt: now,
        probeNonce: now // Dynamic wake nonce to trigger immediate background sentinel wakeup
    };
    publishToFirebase(packet);
    postSignalMessage("phone", packet);
}

// =====================================================
// On-Demand Finite Probe & Ping Engine
// PC only pings when explicitly clicked. Max 5 probes (1s apart).
// Stops immediately once phone responds or times out.
// =====================================================
let activeProbeTimer = null;
let activeProbeCount = 0;
const MAX_PROBES = 12;
let lastPhoneRttMs = -1;
let udpBeaconSocket = null;

function initUdpSocket() {
    if (udpBeaconSocket) return;
    try {
        udpBeaconSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        udpBeaconSocket.bind(() => {
            try { udpBeaconSocket.setBroadcast(true); } catch (_) {}
        });
        udpBeaconSocket.on('error', (err) => {
            console.error('[UDP Beacon] Socket error:', err.message);
        });
        console.log(`[UDP Beacon] Ready on port 2020 for on-demand fast-path beacons (PIN: ${phoneConfig.pairingPin})`);
    } catch (e) {
        console.error('[UDP Beacon] Init error:', e.message);
    }
}

function dispatchLanUdpBeacon(targetDevId = null) {
    initUdpSocket();
    if (!udpBeaconSocket) return;
    try {
        const msg = Buffer.from(`TESTCNNCT_HELLO:${phoneConfig.pairingPin}:${Date.now()}`);
        // Subnet broadcast for any unmapped local devices
        udpBeaconSocket.send(msg, 0, msg.length, 2020, '255.255.255.255', () => {});

        const targetIps = new Set();
        const cleanPhoneIp = (phoneConfig.lanIp || phoneConfig.ip || "").replace(/^.*:/, "").trim();
        if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(cleanPhoneIp)) {
            targetIps.add(cleanPhoneIp);
        }

        // Collect registered device IPs from knownDeviceRegistry (or specifically targetDevId)
        for (const [id, dev] of knownDeviceRegistry.entries()) {
            if (targetDevId && id !== targetDevId) continue;
            if (dev && dev.ip && /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(dev.ip)) {
                targetIps.add(dev.ip);
            }
        }

        // Direct unicast UDP (port 2020) and HTTP /api/wake (port 2019) to bypass AP isolation / router firewall
        for (const ip of targetIps) {
            udpBeaconSocket.send(msg, 0, msg.length, 2020, ip, () => {});
            try {
                const httpReq = http.request({
                    hostname: ip,
                    port: phoneConfig.port || 2019,
                    path: "/api/wake",
                    method: "GET",
                    timeout: 1200
                }, (res) => { res.resume(); });
                httpReq.on("error", () => {});
                httpReq.end();
            } catch (_) {}
            try {
                const httpReq2 = http.request({
                    hostname: ip,
                    port: phoneConfig.port || 2019,
                    path: "/ping",
                    method: "GET",
                    timeout: 1200
                }, (res) => { res.resume(); });
                httpReq2.on("error", () => {});
                httpReq2.end();
            } catch (_) {}
        }

        const ifaces = os.networkInterfaces();
        for (const name of Object.keys(ifaces)) {
            for (const net of ifaces[name]) {
                if (net.family === 'IPv4' && !net.internal) {
                    try {
                        const parts = net.address.split('.').map(Number);
                        const mask = (net.netmask || '255.255.255.0').split('.').map(Number);
                        const bcast = parts.map((p, i) => (p & mask[i]) | (~mask[i] & 255)).join('.');
                        udpBeaconSocket.send(msg, 0, msg.length, 2020, bcast, () => {});
                    } catch (_) {}
                }
            }
        }
    } catch (_) {}
}

function triggerOnDemandProbe(targetDevId = null) {
    if (activeProbeTimer) {
        clearInterval(activeProbeTimer);
        activeProbeTimer = null;
    }
    activeProbeCount = 0;

    console.log(`[Integ®ate-RP] ⚡ Starting on-demand probe for ${targetDevId || 'fleet'} (Max ${MAX_PROBES} attempts)...`);
    broadcastToBrowsers({
        type: 'probe_status',
        state: 'PROBING',
        attempt: 1,
        maxAttempts: MAX_PROBES
    });

    // Check if target device has an active open WebSocket
    let targetWs = null;
    if (targetDevId && connectedPhones.has(targetDevId)) {
        const dev = connectedPhones.get(targetDevId);
        if (dev && dev.ws && dev.ws.readyState === WebSocket.OPEN) {
            targetWs = dev.ws;
        }
    } else if (targetDevId && activePhoneWs && activePhoneWs.deviceId === targetDevId && activePhoneWs.readyState === WebSocket.OPEN) {
        targetWs = activePhoneWs;
    } else if (!targetDevId && activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) {
        targetWs = activePhoneWs;
    }

    if (targetWs) {
        try {
            targetWs.send(JSON.stringify({ type: 'ping', timestamp: Date.now(), probe: 1 }));
        } catch (_) {}
    } else {
        publishTunnelToBroker(true);
        dispatchLanUdpBeacon(targetDevId);
    }

    activeProbeTimer = setInterval(() => {
        activeProbeCount++;
        if (activeProbeCount >= MAX_PROBES) {
            clearInterval(activeProbeTimer);
            activeProbeTimer = null;
            console.log(`[Integ®ate-RP] ⚠️ ${targetDevId || 'Phone'} did not respond after 12 probe attempts. Probing stopped.`);
            const isConnected = !!(activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN);
            broadcastToBrowsers({
                type: 'probe_status',
                state: 'STOPPED',
                connected: isConnected
            });
            return;
        }

        console.log(`[Integ®ate-RP] ⚡ On-demand probe attempt ${activeProbeCount + 1}/${MAX_PROBES}...`);
        broadcastToBrowsers({
            type: 'probe_status',
            state: 'PROBING',
            attempt: activeProbeCount + 1,
            maxAttempts: MAX_PROBES
        });

        let currentTargetWs = null;
        if (targetDevId && connectedPhones.has(targetDevId)) {
            const dev = connectedPhones.get(targetDevId);
            if (dev && dev.ws && dev.ws.readyState === WebSocket.OPEN) {
                currentTargetWs = dev.ws;
            }
        } else if (targetDevId && activePhoneWs && activePhoneWs.deviceId === targetDevId && activePhoneWs.readyState === WebSocket.OPEN) {
            currentTargetWs = activePhoneWs;
        } else if (!targetDevId && activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) {
            currentTargetWs = activePhoneWs;
        }

        if (currentTargetWs) {
            try {
                currentTargetWs.send(JSON.stringify({ type: 'ping', timestamp: Date.now(), probe: activeProbeCount + 1 }));
            } catch (_) {}
        } else {
            // LAN fast-path beaconing without flooding Firebase TLS endpoints
            dispatchLanUdpBeacon(targetDevId);
        }
    }, 1000);
}

function triggerWakePhoneBeacons(targetDevId = null) {
    publishTunnelToBroker(true);
    dispatchLanUdpBeacon(targetDevId);
    triggerOnDemandProbe(targetDevId);
}

function startUdpBeacon() {
    initUdpSocket();
}

function stopUdpBeacon() {
    if (activeProbeTimer) {
        clearInterval(activeProbeTimer);
        activeProbeTimer = null;
    }
    if (udpBeaconSocket) {
        try { udpBeaconSocket.close(); } catch (_) {}
        udpBeaconSocket = null;
    }
}

let lastProcessedSignalText = null;

function pollSignalWorker() {
    const signalHost = getSignalHost();
    if (!signalHost) return;
    if (isPollInProgress) return;
    isPollInProgress = true;

    const pollPath = `/sig/testcnnct_${phoneConfig.pairingPin}/pc`;
    const req = https.request({
        hostname: signalHost,
        port: 443,
        path: pollPath,
        method: 'GET',
        timeout: 4000
    }, (res) => {
        let buffer = '';
        res.on('data', chunk => buffer += chunk);
        res.on('end', () => {
            isPollInProgress = false;
            const trimmed = buffer.trim();
            if (trimmed && trimmed !== 'null') {
                if (trimmed !== lastProcessedSignalText) {
                    lastProcessedSignalText = trimmed;
                    try {
                        const msg = JSON.parse(trimmed);
                        if (msg && msg.type) {
                            handleSignalMessage(msg);
                        }
                    } catch (parseErr) {}
                }
            }
            scheduleNextPoll();
        });
    });

    req.on('timeout', () => {
        try { req.destroy(); } catch (_) {}
        isPollInProgress = false;
        scheduleNextPoll();
    });

    req.on('error', () => {
        isPollInProgress = false;
        scheduleNextPoll();
    });

    req.end();
}

function scheduleNextPoll() {
    if (signalPollTimer) {
        clearTimeout(signalPollTimer);
        signalPollTimer = null;
    }
    if (!getSignalHost() || connectionState === 'CONNECTED') {
        // Suspend background HTTPS matchmaker polling when unconfigured or phone is actively connected
        return;
    }
    signalPollTimer = setTimeout(pollSignalWorker, 1500);
}

function handleSignalMessage(msg) {
    if (!msg || !msg.type) return;

    if (msg.type === 'init' || msg.type === 'get_tunnel' || msg.type === 'phone_opened' || msg.type === 'phone_wake') {
        console.log(`[Cloudflare Tunnel] ⚡ Phone requested tunnel URL (${msg.type}) for PIN: ${phoneConfig.pairingPin}`);
        if (activeTunnelUrl) {
            publishTunnelToBroker(true);
        } else {
            console.log('[Cloudflare Tunnel] Tunnel process is initializing, will dispatch upon URL detection.');
        }
        return;
    }

    if (msg.type === 'session_close' || msg.type === 'app_closing') {
        console.log('[Integ®ate-RP] 📱 Phone session closed signal received.');
        if (activePhoneWs) {
            try { activePhoneWs.close(); } catch (_) {}
            activePhoneWs = null;
        }
        connectionState = 'DISCONNECTED';
        stopPcScreenStreaming(true);
        broadcastToBrowsers({
            type: 'status_change',
            state: connectionState,
            phoneConfig
        });
        return;
    }
}

function stopSignaling() {
    if (signalPollTimer) {
        clearTimeout(signalPollTimer);
        signalPollTimer = null;
    }
    if (tunnelHeartbeatTimer) {
        clearInterval(tunnelHeartbeatTimer);
        tunnelHeartbeatTimer = null;
    }
    isPollInProgress = false;
}

function initSignaling() {
    stopSignaling();

    if (!wsKeepaliveTimer) {
        wsKeepaliveTimer = setInterval(() => {
            if (activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) {
                try {
                    activePhoneWs.ping();
                } catch (_) {}
            }
        }, 30000);
    }

    const signalHost = getSignalHost();
    const firebaseDbHost = getFirebaseDbHost();

    if (!signalHost && !firebaseDbHost) {
        console.log(`[Integ®ate-RP] Standby PIN: ${phoneConfig.pairingPin} | Direct URL / QR / LAN / Tailscale discovery ready (no external relay configured).`);
        return;
    }

    console.log(`[Integ®ate-RP] Custom Relay configured for PIN: ${phoneConfig.pairingPin}`);
    if (firebaseDbHost) {
        console.log(`[Firebase Relay] 🌐 Active matchmaker endpoint: https://${firebaseDbHost}/pins/testcnnct_${phoneConfig.pairingPin}.json`);
    }

    if (signalHost) {
        const healthReq = https.request({
            hostname: signalHost,
            port: 443,
            path: '/',
            method: 'GET',
            timeout: 5000
        }, (res) => {
            let buf = '';
            res.on('data', c => buf += c);
            res.on('end', () => {
                console.log(`[Integ®ate-RP] ✅ Custom Signal Broker reachable (HTTP ${res.statusCode})`);
            });
        });
        healthReq.on('error', (err) => {
            console.error(`[Integ®ate-RP] ⚠️ Signal Broker notice: ${err.message}`);
        });
        healthReq.end();
    }

    if (connectionState !== 'CONNECTED' && getEffectiveConnectUrl()) {
        publishTunnelToBroker(true);
    }

    tunnelHeartbeatTimer = setInterval(() => {
        if (connectionState !== 'CONNECTED' && getEffectiveConnectUrl()) {
            publishTunnelToBroker();
        }
    }, 30000);

    if (signalHost) {
        scheduleNextPoll();
    }
}

// REST API for Public WAN Pairing Info & QR Code
app.get('/api/pc/wan_info', (req, res) => {
    const canSeeSecret = isLocalRequest(req) || (req.headers['x-device-token'] && phoneConfig.deviceToken && req.headers['x-device-token'].trim() === phoneConfig.deviceToken.trim());
    const connectUrl = getEffectiveConnectUrl();
    const signalHost = getSignalHost();
    const firebaseDbHost = getFirebaseDbHost();
    let connectUri = null;
    if (connectUrl || signalHost || firebaseDbHost) {
        const params = new URLSearchParams();
        if (connectUrl) params.set('url', connectUrl);
        if (canSeeSecret) params.set('pin', phoneConfig.pairingPin);
        if (signalHost) params.set('signal', signalHost);
        if (firebaseDbHost) params.set('fb', firebaseDbHost);
        connectUri = `integrate://pair?${params.toString()}`;
    }
    res.json({
        success: true,
        networkMode: phoneConfig.networkMode || 'cloudflare_quick',
        tunnelUrl: activeTunnelUrl,
        connectUrl,
        pin: canSeeSecret ? phoneConfig.pairingPin : '******',
        pcName: phoneConfig.controllerTitle || os.hostname(),
        connected: connectionState === 'CONNECTED',
        connectUri
    });
});

// Middleware: Verify Device Authentication for remote REST requests
function requireDeviceAuth(req, res, next) {
    const remoteIp = req.socket.remoteAddress;
    // Allow local development / loopback
    if (remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1') {
        return next();
    }
    const token = req.headers['x-device-token'] || req.query.token || (req.body && req.body.token);
    if (token && phoneConfig.deviceToken && token.trim() === phoneConfig.deviceToken.trim()) {
        return next();
    }
    return res.status(401).json({ error: 'Unauthorized: Valid device token required' });
}

// REST API to query current PC tunnel state directly (Scrub sensitive tokens from public requests)
app.get('/api/pc/tunnel', (req, res) => {
    const remoteIp = req.socket.remoteAddress;
    const isLocal = (remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1');
    const token = req.headers['x-device-token'] || req.query.token;
    const isTokenMatch = (token && phoneConfig.deviceToken && token.trim() === phoneConfig.deviceToken.trim());

    res.json({
        success: true,
        url: activeTunnelUrl,
        pin: (isLocal || isTokenMatch) ? phoneConfig.pairingPin : '******',
        deviceToken: (isLocal || isTokenMatch) ? phoneConfig.deviceToken : undefined,
        pcName: os.hostname(),
        connected: connectionState === 'CONNECTED'
    });
});

// Endpoint to manually or automatically trigger a wake beacon to paired phone
app.all(['/api/wake_phone', '/api/pc/wake'], (req, res) => {
    triggerWakePhoneBeacons();
    res.json({
        success: true,
        message: 'Wake beacons dispatched to phone via UDP burst and WAN push',
        pin: phoneConfig.pairingPin,
        tunnelUrl: activeTunnelUrl
    });
});

// Fast lightweight LAN ping endpoint for phone on-open probe
app.get(['/api/phone/ping', '/api/ping'], (req, res) => {
    res.json({
        success: true,
        pcName: os.hostname(),
        pin: phoneConfig.pairingPin,
        tunnelUrl: activeTunnelUrl,
        connected: connectionState === 'CONNECTED'
    });
});

// =====================================================
// PC-Side Direct MKV Screen Recording Engine
// =====================================================
function startServerRecording() {
    if (activeMkvWriter) {
        console.log('[Recording] Recording already active.');
        return;
    }
    if (currentMode === 'camera') {
        broadcastToBrowsers({
            type: 'recording_error',
            message: 'Screen recording is not available in Camera viewfinder mode.'
        });
        return;
    }
    const width = phoneScreenWidth || 1080;
    const height = phoneScreenHeight || 2400;
    const now = new Date();
    const pad = (n) => n.toString().padStart(2, '0');
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const filename = `Integrate-RP_Screen_Record_${dateStr}.mkv`;
    const filePath = path.join(recordingsDir, filename);

    try {
        activeMkvWriter = new MkvWriter(filePath, width, height);
        recordingStartTime = Date.now();
        console.log(`[Recording] 🔴 Started PC-side Direct MKV recording to: ${filePath} (${width}x${height}, mode: ${currentMode})`);

        broadcastToBrowsers({
            type: 'recording_status',
            isRecording: true,
            mode: currentMode,
            filename,
            filePath
        });

        if (recordingProgressTimer) clearInterval(recordingProgressTimer);
        recordingProgressTimer = setInterval(() => {
            if (!activeMkvWriter) return;
            const stats = activeMkvWriter.getStats();
            broadcastToBrowsers({
                type: 'recording_progress',
                isRecording: true,
                durationSec: stats.durationSec,
                sizeMb: stats.sizeMb,
                framesCount: stats.framesCount
            });
        }, 1000);
    } catch (err) {
        console.error('[Recording] Failed to start MKV recording:', err.message);
        broadcastToBrowsers({
            type: 'recording_error',
            message: err.message
        });
    }
}

function stopServerRecording() {
    if (!activeMkvWriter) return;
    if (recordingProgressTimer) {
        clearInterval(recordingProgressTimer);
        recordingProgressTimer = null;
    }

    const writer = activeMkvWriter;
    activeMkvWriter = null;

    writer.finalize().then((stats) => {
        lastRecordedFileStats = stats;
        console.log(`[Recording] ⏹️ Stopped recording: ${stats.filename} (${stats.sizeMb}, ${stats.frameCount} frames, ${stats.durationSec}s)`);
        broadcastToBrowsers({
            type: 'recording_finished',
            isRecording: false,
            filename: stats.filename,
            filePath: stats.filePath,
            sizeMb: stats.sizeMb,
            durationSec: stats.durationSec,
            frameCount: stats.frameCount
        });
    }).catch((err) => {
        console.error('[Recording] Error finalizing MKV recording:', err.message);
        broadcastToBrowsers({
            type: 'recording_finished',
            isRecording: false,
            error: err.message
        });
    });
}

// =====================================================
// PC-Side Direct WAV Microphone Audio Recording Engine
// =====================================================
function startServerMicRecording() {
    if (activeWavWriter) {
        console.log('[Mic Recording] Recording already active.');
        return;
    }
    const now = new Date();
    const pad = (n) => n.toString().padStart(2, '0');
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const filename = `Integrate-RP_Mic_Record_${dateStr}.wav`;
    const filePath = path.join(recordingsDir, filename);

    try {
        activeWavWriter = new WavWriter(filePath, 16000, 1, 16);
        micRecordingStartTime = Date.now();
        console.log(`[Mic Recording] 🔴 Started PC-side Direct WAV mic recording to: ${filePath}`);

        // Automatically ensure phone mic stream is active
        if (activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) {
            sendToPhone({ action: 'start_mic_stream' });
        }

        broadcastToBrowsers({
            type: 'mic_recording_status',
            isRecording: true,
            filename,
            filePath
        });

        if (micRecordingProgressTimer) clearInterval(micRecordingProgressTimer);
        micRecordingProgressTimer = setInterval(() => {
            if (!activeWavWriter) return;
            const stats = activeWavWriter.getStats();
            broadcastToBrowsers({
                type: 'mic_recording_progress',
                isRecording: true,
                durationSec: stats.durationSec,
                sizeMb: stats.sizeMb,
                totalBytes: stats.totalBytes
            });
        }, 1000);
    } catch (err) {
        console.error('[Mic Recording] Failed to start WAV recording:', err.message);
        broadcastToBrowsers({
            type: 'mic_recording_error',
            message: err.message
        });
    }
}

function stopServerMicRecording() {
    if (!activeWavWriter) return;
    if (micRecordingProgressTimer) {
        clearInterval(micRecordingProgressTimer);
        micRecordingProgressTimer = null;
    }

    const writer = activeWavWriter;
    activeWavWriter = null;

    writer.finalize().then((stats) => {
        lastRecordedMicStats = stats;
        console.log(`[Mic Recording] ⏹️ Stopped mic recording: ${stats.filename} (${stats.sizeMb}, ${stats.durationSec}s)`);
        broadcastToBrowsers({
            type: 'mic_recording_finished',
            isRecording: false,
            filename: stats.filename,
            filePath: stats.filePath,
            sizeMb: stats.sizeMb,
            durationSec: stats.durationSec
        });
    }).catch((err) => {
        console.error('[Mic Recording] Error finalizing WAV recording:', err.message);
        broadcastToBrowsers({
            type: 'mic_recording_finished',
            isRecording: false,
            error: err.message
        });
    });
}

// =====================================================
// PC-Side Direct MKV Camera Video Recording Engine
// =====================================================
function startServerCameraRecording(reqWidth, reqHeight) {
    if (activeCameraMkvWriter) {
        console.log('[Camera Recording] Recording already active.');
        return;
    }
    const width = parseInt(reqWidth, 10) || lastKnownCameraWidth || 1280;
    const height = parseInt(reqHeight, 10) || lastKnownCameraHeight || 720;
    const now = new Date();
    const pad = (n) => n.toString().padStart(2, '0');
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const filename = `Integrate-RP_Camera_Record_${dateStr}.mkv`;
    const filePath = path.join(recordingsDir, filename);

    try {
        activeCameraMkvWriter = new MkvWriter(filePath, width, height);
        cameraRecordingStartTime = Date.now();
        console.log(`[Camera Recording] 🔴 Started PC-side Direct MKV camera recording to: ${filePath} (${width}x${height})`);

        // Automatically ensure camera stream is active if not already
        if (currentMode !== 'camera') {
            currentMode = 'camera';
            sendToPhone({ type: 'set_mode', mode: 'camera' });
            broadcastToBrowsers({ type: 'mode_changed', mode: 'camera' });
        }

        broadcastToBrowsers({
            type: 'camera_recording_status',
            isRecording: true,
            filename,
            filePath,
            width,
            height
        });

        if (cameraRecordingProgressTimer) clearInterval(cameraRecordingProgressTimer);
        cameraRecordingProgressTimer = setInterval(() => {
            if (!activeCameraMkvWriter) return;
            const stats = activeCameraMkvWriter.getStats();
            broadcastToBrowsers({
                type: 'camera_recording_progress',
                isRecording: true,
                durationSec: stats.durationSec,
                sizeMb: stats.sizeMb,
                frameCount: stats.framesCount,
                framesCount: stats.framesCount
            });
        }, 1000);
    } catch (err) {
        console.error('[Camera Recording] Failed to start MKV camera recording:', err.message);
        broadcastToBrowsers({
            type: 'camera_recording_error',
            message: err.message
        });
    }
}

function stopServerCameraRecording() {
    if (!activeCameraMkvWriter) return;
    if (cameraRecordingProgressTimer) {
        clearInterval(cameraRecordingProgressTimer);
        cameraRecordingProgressTimer = null;
    }

    const writer = activeCameraMkvWriter;
    activeCameraMkvWriter = null;

    writer.finalize().then((stats) => {
        lastCameraRecordingStats = stats;
        console.log(`[Camera Recording] ⏹️ Stopped camera recording: ${stats.filename} (${stats.sizeMb}, ${stats.frameCount} frames, ${stats.durationSec}s)`);
        broadcastToBrowsers({
            type: 'camera_recording_finished',
            isRecording: false,
            filename: stats.filename,
            filePath: stats.filePath,
            sizeMb: stats.sizeMb,
            durationSec: stats.durationSec,
            frameCount: stats.frameCount
        });
    }).catch((err) => {
        console.error('[Camera Recording] Error finalizing MKV camera recording:', err.message);
        broadcastToBrowsers({
            type: 'camera_recording_finished',
            isRecording: false,
            error: err.message
        });
    });
}

// REST Endpoints for Recordings Management
app.post('/api/recordings/open', (req, res) => {
    const targetFile = (req.body && req.body.filePath) || (lastRecordedFileStats && lastRecordedFileStats.filePath);
    try {
        if (targetFile && fs.existsSync(targetFile)) {
            child_process.exec(`explorer.exe /select,"${path.resolve(targetFile)}"`);
        } else {
            child_process.exec(`explorer.exe "${path.resolve(recordingsDir)}"`);
        }
        res.json({ success: true });
    } catch (err) {
        console.error('[Recording] Error opening folder:', err.message);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/recordings/download/:filename', (req, res) => {
    const filename = path.basename(req.params.filename);
    const targetPath = path.join(recordingsDir, filename);
    if (fs.existsSync(targetPath)) {
        res.download(targetPath, filename);
    } else {
        res.status(404).send('Recording file not found');
    }
});

// Hub Transfers and Local Recordings API
app.get('/api/hub/items', (req, res) => {
    try {
        const recordings = [];
        if (fs.existsSync(recordingsDir)) {
            const files = fs.readdirSync(recordingsDir);
            for (const f of files) {
                try {
                    const full = path.join(recordingsDir, f);
                    const st = fs.statSync(full);
                    if (st.isFile()) {
                        let cat = 'recording';
                        if (f.startsWith('screen_rec_')) cat = 'screen';
                        else if (f.startsWith('mic_rec_')) cat = 'mic';
                        else if (f.startsWith('camera_rec_')) cat = 'camera';

                        recordings.push({
                            id: 'rec_' + f,
                            name: f,
                            filename: f,
                            category: cat,
                            size: st.size,
                            timestamp: st.mtimeMs,
                            url: `/api/recordings/download/${encodeURIComponent(f)}`
                        });
                    }
                } catch (_) {}
            }
        }

        // Active downloads currently streaming
        const activeList = [];
        for (const [dlId, dl] of activePhoneFileDownloads.entries()) {
            activeList.push({
                downloadId: dlId,
                name: dl.fileName,
                receivedBytes: dl.receivedBytes || 0,
                totalSize: dl.totalSize || 0
            });
        }

        // Active recording status
        const activeRecording = activeMkvWriter ? 'screen' : (activeWavWriter ? 'mic' : (activeCameraMkvWriter ? 'camera' : null));

        res.json({
            downloads: downloadsHistory,
            recordings: recordings.sort((a, b) => b.timestamp - a.timestamp),
            activeDownloads: activeList,
            activeRecording: activeRecording
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/hub/cancel-download', (req, res) => {
    const downloadId = req.body?.downloadId;
    if (downloadId && activePhoneFileDownloads.has(downloadId)) {
        const dl = activePhoneFileDownloads.get(downloadId);
        if (dl.timer) clearTimeout(dl.timer);
        activePhoneFileDownloads.delete(downloadId);
        if (dl.targetWs && dl.targetWs.readyState === WebSocket.OPEN) {
            try {
                dl.targetWs.send(JSON.stringify({ action: 'phone_file_download_cancel', downloadId }));
            } catch (_) {}
        }
        if (!dl.res.headersSent) {
            dl.res.status(499).send('Download cancelled by user');
        } else {
            dl.res.end();
        }
        return res.json({ success: true, message: `Download ${downloadId} cancelled` });
    }
    res.status(404).json({ error: 'Download not found or already completed' });
});

app.post('/api/hub/cancel-recording', (req, res) => {
    let stopped = false;
    if (activeMkvWriter) {
        stopServerRecording();
        stopped = true;
    }
    if (activeWavWriter) {
        stopServerMicRecording();
        stopped = true;
    }
    if (activeCameraMkvWriter) {
        stopServerCameraRecording();
        stopped = true;
    }
    res.json({ success: true, stopped });
});

app.delete('/api/hub/recordings/:filename', (req, res) => {
    const filename = path.basename(req.params.filename);
    const target = path.join(recordingsDir, filename);
    try {
        if (fs.existsSync(target)) {
            fs.unlinkSync(target);
            return res.json({ success: true, filename });
        }
        res.status(404).json({ error: 'Recording file not found' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/hub/downloads/:id', (req, res) => {
    const id = req.params.id;
    downloadsHistory = downloadsHistory.filter(d => d.id !== id);
    saveDownloadsHistory();
    res.json({ success: true, id });
});

// Upgrade handling for WebSockets: Browser Dashboard (/ws-browser) & Phone Remote Tunnel (/ws-phone)
server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url, `http://${request.headers.host}`).pathname;
    if (pathname === '/ws-browser') {
        wssBrowser.handleUpgrade(request, socket, head, (ws) => {
            wssBrowser.emit('connection', ws, request);
        });
    } else if (pathname === '/ws-phone') {
        wssPhone.handleUpgrade(request, socket, head, (ws) => {
            wssPhone.emit('connection', ws, request);
        });
    } else {
        socket.destroy();
    }
});

// Phone Remote Connection Handling via Cloudflare Quick Tunnel or LAN Fast-Path
wssPhone.on('connection', (ws, request) => {
    const rawIp = (request && request.socket && request.socket.remoteAddress) || (ws._socket && ws._socket.remoteAddress) || '';
    const cleanIp = rawIp.replace(/^.*:/, '');
    const headers = (request && request.headers) || {};
    const hasCfHeader = !!(headers['cf-connecting-ip'] || headers['cf-ray'] || headers['cf-visitor'] || headers['x-forwarded-for']);
    const isLoopback = cleanIp === '127.0.0.1' || cleanIp === 'localhost' || cleanIp === '::1';
    const isPrivateLanIp = /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(cleanIp);
    const isLan = !hasCfHeader && !isLoopback && isPrivateLanIp;
    console.log(`[Integ®ate-RP] 📱 Inbound phone socket from ${isLan ? 'Local LAN Fast-Path (' + cleanIp + ')' : 'Cloudflare WAN Tunnel'}...`);
    ws.isAuthenticated = false;
    ws.isLan = isLan;
    ws.cleanIp = cleanIp;

    // Security Gate: 10-second authentication timeout
    const authTimeout = setTimeout(() => {
        if (!ws.isAuthenticated && ws.readyState === WebSocket.OPEN) {
            console.warn('[Security] ⚠️ Phone socket failed to authenticate within 10s. Closing connection.');
            try { ws.close(4001, 'Authentication Timeout'); } catch (_) {}
        }
    }, 10000);

    ws.on('message', (data, isBinary) => {
        if (isBinary) {
            // Forward frames from the active phone socket (or when single phone is connected)
            if (!activePhoneWs || ws === activePhoneWs) {
                if (activeMkvWriter) {
                    try {
                        activeMkvWriter.addFrame(data);
                    } catch (recErr) {
                        console.error('[Recording] Frame append error:', recErr.message);
                    }
                }
                if (activeCameraMkvWriter) {
                    try {
                        activeCameraMkvWriter.addFrame(data);
                    } catch (camErr) {
                        console.error('[Camera Recording] Frame append error:', camErr.message);
                    }
                }
                broadcastBinaryToBrowsers(data);
            }
            return;
        }
        try {
            const str = data.toString().trim();
            const msg = str.startsWith('{') ? JSON.parse(str) : { action: str };
            if (msg.action && typeof msg.action === 'string' && msg.action.trim().startsWith('{')) {
                try {
                    const nested = JSON.parse(msg.action);
                    Object.assign(msg, nested);
                } catch (_) {}
            }

            if (msg.type === 'pair_request') {
                const incomingIdentity = extractDeviceIdentity(msg, ws.cleanIp);
                const candidateDeviceId = resolveCanonicalDeviceId(msg, incomingIdentity);
                const blockedMatch = findBlockedRecord(incomingIdentity, candidateDeviceId);
                if (blockedMatch) {
                    clearTimeout(authTimeout);
                    ws.isAuthenticated = false;
                    ws._removedOrBlocked = true;
                    console.warn(`[Security] Rejected blocked phone connection attempt: ${blockedMatch.name || candidateDeviceId} (AndroidId=${incomingIdentity.androidId || 'none'}, Sig=${(incomingIdentity.identitySignature || '').slice(0, 12)}, IP=${ws.cleanIp})`);
                    try {
                        ws.send(JSON.stringify({
                            type: 'pair_response',
                            success: false,
                            blocked: true,
                            blockedNonce: Date.now(),
                            message: 'This device is blocked by the Integ®ate-RP controller.'
                        }));
                    } catch (_) {}
                    try { ws.close(4003, 'Device Blocked'); } catch (_) {}
                    return;
                }

                const pin = (msg.pin || '').toString().replace(/\D/g, '');
                const token = (msg.deviceToken || msg.token || '').toString().trim();
                const expectedPin = phoneConfig.pairingPin.replace(/\D/g, '');
                const expectedToken = (phoneConfig.deviceToken || '').trim();

                const isPinValid = (pin && pin === expectedPin);
                const isTokenValid = (token && expectedToken && token === expectedToken);

                if (isPinValid || isTokenValid) {
                    ws.isAuthenticated = true;
                    clearTimeout(authTimeout);
                    console.log(`[Cloudflare Tunnel] ✅ Successfully authenticated Phone via ${isTokenValid ? 'Device Token' : 'PIN (' + pin + ')'}!`);
                    if (msg.deviceName) {
                        phoneConfig.deviceName = msg.deviceName;
                    }
                    if (msg.lanIp && typeof msg.lanIp === 'string') {
                        const cleanLanIp = msg.lanIp.replace(/^.*:/, '').trim();
                        if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(cleanLanIp)) {
                            phoneConfig.lanIp = cleanLanIp;
                            if (ws.isLan) {
                                phoneConfig.ip = cleanLanIp;
                            }
                            saveConfig();
                        }
                    } else if (ws.isLan) {
                        phoneConfig.ip = ws.cleanIp;
                        saveConfig();
                    }

                    // Stop any active PC probe cycle immediately
                    if (activeProbeTimer) {
                        clearInterval(activeProbeTimer);
                        activeProbeTimer = null;
                        activeProbeCount = 0;
                    }

                    // Multi-Device Fleet Registry: canonical ID backed by complete phone identity
                    const deviceId = candidateDeviceId;
                    ws.deviceId = deviceId;
                    ws.deviceName = incomingIdentity.deviceName || msg.deviceName || 'Android Device';
                    ws.deviceModel = incomingIdentity.model || msg.model || ws.deviceName || 'Android';
                    ws.deviceIp = ws.isLan ? ws.cleanIp : (msg.lanIp || ws.cleanIp || 'Cloudflare WAN');

                    // If reconnecting with same deviceId, close older socket for that specific device
                    if (connectedPhones.has(deviceId)) {
                        const existing = connectedPhones.get(deviceId);
                        if (existing && existing.ws && existing.ws !== ws) {
                            try { existing.ws.close(1000, 'Replaced by reconnecting session'); } catch (_) {}
                        }
                    }

                    connectedPhones.set(deviceId, {
                        id: deviceId,
                        ws: ws,
                        name: ws.deviceName,
                        model: ws.deviceModel,
                        ip: ws.deviceIp,
                        isLan: ws.isLan,
                        rtt: lastPhoneRttMs > 0 ? lastPhoneRttMs : 15,
                        identity: incomingIdentity,
                        telemetry: telemetryCache || {},
                        connectedAt: Date.now()
                    });

                    // Persist device and complete identity in the fleet registry
                    knownDeviceRegistry.set(deviceId, {
                        id: deviceId,
                        name: ws.deviceName,
                        model: ws.deviceModel,
                        ip: ws.deviceIp,
                        isLan: ws.isLan,
                        rtt: lastPhoneRttMs > 0 ? lastPhoneRttMs : 15,
                        identity: incomingIdentity,
                        telemetry: telemetryCache || {},
                        lastSeen: Date.now()
                    });
                    saveFleetRegistry();

                    // Set as activePhoneWs if none exists or if it was the active device
                    if (!activePhoneWs || activePhoneWs.readyState !== WebSocket.OPEN || activePhoneWs.deviceId === deviceId) {
                        activePhoneWs = ws;
                    }
                    connectionState = 'CONNECTED';

                    broadcastFleetUpdate();

                    broadcastToBrowsers({
                        type: 'status_change',
                        state: 'CONNECTED',
                        rtt: lastPhoneRttMs > 0 ? lastPhoneRttMs : 15,
                        phoneConfig: { ...getSafePhoneConfig(), ip: ws.isLan ? ws.cleanIp : (phoneConfig.lanIp || getEffectiveConnectUrl() || 'WAN Tunnel'), isTunnel: !ws.isLan }
                    });
                    ws.send(JSON.stringify({
                        type: 'pair_response',
                        success: true,
                        deviceToken: phoneConfig.deviceToken,
                        pcName: phoneConfig.controllerTitle || os.hostname(),
                        fps: 30
                    }));

                    try {
                        ws.send(JSON.stringify({
                            type: 'pc_battery_status',
                            percent: batteryInfoCache.percent,
                            isCharging: batteryInfoCache.isCharging,
                            hasBattery: batteryInfoCache.hasBattery
                        }));
                    } catch (_) {}
                } else {
                    console.warn(`[Security] ⚠️ Authentication failed from Phone. Invalid PIN or token.`);
                    ws.send(JSON.stringify({
                        type: 'pair_response',
                        success: false,
                        message: 'Invalid 6-digit PIN or Device Token'
                    }));
                }
                return;
            }

            // Security gate: Disallow all remote control commands unless authenticated!
            if (!ws.isAuthenticated) {
                if (msg.action === 'ping' || msg.type === 'ping') {
                    try { ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() })); } catch (_) {}
                    return;
                }
                console.warn(`[Security] ⚠️ Blocked unauthenticated command '${msg.action || msg.type}' from phone socket.`);
                return;
            }

            if (msg.action === 'ping' || msg.type === 'ping') {
                try { ws.send(JSON.stringify({ type: 'pong', timestamp: msg.timestamp || Date.now() })); } catch (_) {}
                return;
            }

            if (msg.action === 'pong' || msg.type === 'pong') {
                const now = Date.now();
                const sentTime = msg.timestamp ? parseInt(msg.timestamp, 10) : now;
                const rtt = Math.max(1, now - sentTime);
                lastPhoneRttMs = rtt;

                if (ws.deviceId && connectedPhones.has(ws.deviceId)) {
                    const devEntry = connectedPhones.get(ws.deviceId);
                    devEntry.rtt = rtt;
                    if (knownDeviceRegistry.has(ws.deviceId)) {
                        knownDeviceRegistry.get(ws.deviceId).rtt = rtt;
                    }
                }

                if (activeProbeTimer) {
                    clearInterval(activeProbeTimer);
                    activeProbeTimer = null;
                    activeProbeCount = 0;
                }
                connectionState = 'CONNECTED';
                console.log(`[Integ®ate-RP] ✅ Phone responded to probe with PONG (RTT: ${rtt}ms)! Probing finished.`);
                broadcastFleetUpdate();
                broadcastToBrowsers({
                    type: 'status_change',
                    state: 'CONNECTED',
                    rtt,
                    phoneConfig: { ...getSafePhoneConfig(), ip: ws.isLan ? ws.cleanIp : (phoneConfig.lanIp || getEffectiveConnectUrl() || 'WAN Tunnel'), isTunnel: !ws.isLan }
                });
                return;
            }

            // Self-healing: If an authenticated phone socket is communicating, guarantee presence in connectedPhones and activePhoneWs
            if (ws.deviceId && ws.readyState === WebSocket.OPEN) {
                const currentEntry = connectedPhones.get(ws.deviceId);
                if (!currentEntry || currentEntry.ws !== ws) {
                    connectedPhones.set(ws.deviceId, {
                        id: ws.deviceId,
                        ws: ws,
                        name: ws.deviceName || 'Android Device',
                        model: ws.deviceModel || 'Android',
                        ip: ws.deviceIp || (ws.isLan ? ws.cleanIp : 'Cloudflare WAN'),
                        isLan: !!ws.isLan,
                        rtt: lastPhoneRttMs > 0 ? lastPhoneRttMs : 15,
                        telemetry: telemetryCache || {},
                        connectedAt: Date.now()
                    });
                    if (!activePhoneWs || activePhoneWs.readyState !== WebSocket.OPEN) {
                        activePhoneWs = ws;
                        connectionState = 'CONNECTED';
                    }
                    broadcastFleetUpdate();
                    broadcastToBrowsers({
                        type: 'status_change',
                        state: 'CONNECTED',
                        rtt: lastPhoneRttMs > 0 ? lastPhoneRttMs : 15,
                        phoneConfig: { ...getSafePhoneConfig(), ip: ws.isLan ? ws.cleanIp : (phoneConfig.lanIp || getEffectiveConnectUrl() || 'WAN Tunnel'), isTunnel: !ws.isLan }
                    });
                }
            }

            handlePhoneMessage(msg, ws);
        } catch (err) {
            console.error('[Tunnel] Error processing message from phone:', err);
        }
    });

    ws.on('close', (code, reason) => {
        clearTimeout(authTimeout);
        if (ws._removedOrBlocked) return;
        if (ws.deviceId) {
            // Guard: Only delete from connectedPhones if the closing socket is the CURRENT active socket for this device!
            if (connectedPhones.get(ws.deviceId)?.ws === ws) {
                const devEntry = connectedPhones.get(ws.deviceId);
                if (knownDeviceRegistry.has(ws.deviceId)) {
                    const reg = knownDeviceRegistry.get(ws.deviceId);
                    reg.lastSeen = Date.now();
                    if (devEntry && devEntry.telemetry) reg.telemetry = devEntry.telemetry;
                    saveFleetRegistry();
                }
                connectedPhones.delete(ws.deviceId);
                console.log(`[Cloudflare Tunnel] 📱 Disconnected device ${ws.deviceId} removed from active fleet.`);
            } else {
                console.log(`[Cloudflare Tunnel] 📱 Superseded socket for ${ws.deviceId} closed (${code}). Active connection preserved.`);
            }
        }
        broadcastFleetUpdate();

        if (activePhoneWs === ws) {
            console.log(`[Cloudflare Tunnel] 📱 Active Phone socket disconnected (${code}: ${reason || 'Normal'}).`);
            let nextWs = null;
            // First check if current device has a newer active socket
            if (ws.deviceId && connectedPhones.has(ws.deviceId)) {
                const sameDev = connectedPhones.get(ws.deviceId);
                if (sameDev && sameDev.ws && sameDev.ws.readyState === WebSocket.OPEN) {
                    nextWs = sameDev.ws;
                }
            }
            // Otherwise search for any other connected device
            if (!nextWs) {
                for (const dev of connectedPhones.values()) {
                    if (dev.ws && dev.ws.readyState === WebSocket.OPEN) {
                        nextWs = dev.ws;
                        break;
                    }
                }
            }
            if (nextWs) {
                activePhoneWs = nextWs;
                connectionState = 'CONNECTED';
                console.log(`[Fleet] Active phone seamlessly switched to connected device: ${nextWs.deviceName} (${nextWs.deviceId})`);
                broadcastToBrowsers({
                    type: 'status_change',
                    state: 'CONNECTED',
                    phoneConfig: { ...getSafePhoneConfig(), ip: nextWs.deviceIp, isTunnel: !nextWs.isLan }
                });
            } else {
                activePhoneWs = null;
                connectionState = 'DISCONNECTED';
                if (activeMkvWriter) {
                    console.log('[Recording] Phone disconnected, auto-finalizing active recording...');
                    stopServerRecording();
                }
                if (activeWavWriter) {
                    console.log('[Mic Recording] Phone disconnected, auto-finalizing active mic recording...');
                    stopServerMicRecording();
                }
                if (activeCameraMkvWriter) {
                    console.log('[Camera Recording] Phone disconnected, auto-finalizing active camera recording...');
                    stopServerCameraRecording();
                }
                scheduleNextPoll();
                broadcastToBrowsers({
                    type: 'status_change',
                    state: connectionState,
                    phoneConfig
                });
            }
        } else {
            console.log(`[Cloudflare Tunnel] 📱 Standby phone socket closed (${code}). Active session preserved.`);
        }
    });

    ws.on('error', (err) => {
        clearTimeout(authTimeout);
        console.warn('[Cloudflare Tunnel] Phone socket notice:', err.message);
    });
});

function getFleetList() {
    const list = [];
    const seenIds = new Set();
    const curActiveId = preferredActiveDeviceId || (activePhoneWs ? activePhoneWs.deviceId : null);

    // 1. All currently connected active & standby phones
    for (const [id, dev] of connectedPhones.entries()) {
        if (dev.ws && dev.ws.readyState === WebSocket.OPEN) {
            seenIds.add(id);
            list.push({
                id: dev.id,
                name: dev.name,
                model: dev.model,
                ip: dev.ip,
                isLan: dev.isLan,
                rtt: dev.rtt || 15,
                isOnline: true,
                isActive: curActiveId ? (curActiveId === dev.id) : (activePhoneWs === dev.ws),
                isLocked: dev.isLocked !== undefined ? dev.isLocked : (dev.telemetry?.isLocked ?? false),
                isScreenOn: dev.isScreenOn !== undefined ? dev.isScreenOn : (dev.telemetry?.isScreenOn ?? true),
                activeApp: dev.activeApp || dev.telemetry?.activeApp || (dev.isLocked ? 'Lock Screen' : 'Home Screen'),
                activePackage: dev.activePackage || dev.telemetry?.activePackage || '',
                identity: dev.identity || null,
                telemetry: dev.telemetry || {},
                lastSeen: Date.now()
            });
        }
    }

    // 2. All registered historical devices not currently connected
    for (const [id, dev] of knownDeviceRegistry.entries()) {
        if (!seenIds.has(id)) {
            list.push({
                id: dev.id,
                name: dev.name || 'Android Device',
                model: dev.model || 'Android',
                ip: dev.ip || 'Cloudflare WAN',
                isLan: !!dev.isLan,
                rtt: dev.rtt || 0,
                isOnline: false,
                isActive: Boolean(curActiveId && curActiveId === dev.id),
                isLocked: dev.isLocked !== undefined ? dev.isLocked : (dev.telemetry?.isLocked ?? false),
                isScreenOn: dev.isScreenOn !== undefined ? dev.isScreenOn : (dev.telemetry?.isScreenOn ?? false),
                activeApp: dev.activeApp || dev.telemetry?.activeApp || 'Offline',
                activePackage: dev.activePackage || dev.telemetry?.activePackage || '',
                identity: dev.identity || null,
                telemetry: dev.telemetry || {},
                lastSeen: dev.lastSeen || 0
            });
        }
    }

    return list;
}

function broadcastFleetUpdate() {
    const curActiveId = preferredActiveDeviceId || (activePhoneWs ? activePhoneWs.deviceId : null);
    broadcastToBrowsers({
        type: 'fleet_update',
        devices: getFleetList(),
        activeDeviceId: curActiveId
    });
}

function broadcastToBrowsers(message) {
    const payload = typeof message === 'string' ? message : JSON.stringify(message);
    wssBrowser.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            if (message && message.type === 'mic_audio' && client.bufferedAmount > 8192) {
                return;
            }
            client.send(payload);
        }
    });
}

function broadcastToPhoneRemote(message) {
    const payload = typeof message === 'string' ? message : JSON.stringify(message);
    if (typeof message === 'object' && message && message.deviceId && connectedPhones.has(message.deviceId)) {
        const target = connectedPhones.get(message.deviceId);
        if (target && target.ws && target.ws.readyState === WebSocket.OPEN) {
            try {
                target.ws.send(payload);
                return;
            } catch (_) {}
        }
    }
    if (activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) {
        try {
            activePhoneWs.send(payload);
        } catch (_) {}
    }
}

function broadcastBinaryToBrowsers(buffer) {
    wssBrowser.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            if (client.bufferedAmount === 0) {
                client.send(buffer, { binary: true });
            }
        }
    });
}

// Resilient Phone Daemon Auto-Reconnect Engine
let autoReconnectTimer = null;
let isExplicitlyDisconnected = false;

// Manage connection to Phone Daemon
function connectToPhone() {
    if (autoReconnectTimer) {
        clearTimeout(autoReconnectTimer);
        autoReconnectTimer = null;
    }

    if (!phoneConfig.ip || typeof phoneConfig.ip !== 'string' || phoneConfig.ip.trim() === '') {
        return;
    }

    if (connectionState === 'CONNECTED' || connectionState === 'CONNECTING' || activePhoneWs) {
        return;
    }

    const cleanPhoneIp = phoneConfig.ip.replace(/^.*:/, '').trim();
    if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(cleanPhoneIp)) {
        return;
    }

    isExplicitlyDisconnected = false;
    connectionState = 'CONNECTING';
    broadcastToBrowsers({ type: 'status_change', state: connectionState });
    console.log(`[PC] Probing Phone daemon at ws://${cleanPhoneIp}:${phoneConfig.port}/ws...`);

    try {
        const phoneWsUrl = `ws://${cleanPhoneIp}:${phoneConfig.port}/ws?token=${encodeURIComponent(phoneConfig.deviceToken || phoneConfig.token)}&pin=${encodeURIComponent(phoneConfig.pairingPin || '')}`;
        phoneSocket = new WebSocket(phoneWsUrl, {
            handshakeTimeout: 3500
        });

        phoneSocket.on('open', () => {
            console.log('[PC] Successfully connected to Phone daemon over LAN!');
            connectionState = 'CONNECTED';
            broadcastToBrowsers({ type: 'status_change', state: connectionState, phoneConfig: getSafePhoneConfig() });

            // Request initial telemetry and SMS history right away
            requestTelemetry();
            sendToPhone({ action: 'get_sms' });

            // Set initial mode
            sendToPhone({
                type: 'set_mode',
                mode: currentMode,
                quality: streamQuality
            });
        });

        phoneSocket.on('message', (data, isBinary) => {
            if (isBinary) {
                if (activeMkvWriter) {
                    try { activeMkvWriter.addFrame(data); } catch (_) {}
                }
                if (activeCameraMkvWriter) {
                    try { activeCameraMkvWriter.addFrame(data); } catch (_) {}
                }
                broadcastBinaryToBrowsers(data);
                return;
            }
            try {
                const msg = JSON.parse(data.toString());
                handlePhoneMessage(msg);
            } catch (err) {
                console.error('[PC] Error parsing message from phone:', err);
            }
        });

        phoneSocket.on('close', (code, reason) => {
            if (connectionState === 'CONNECTING') {
                console.log(`[PC] Direct dial to Phone closed (${code}${reason ? ' - ' + reason : ''}). Standing by for phone inbound connection...`);
            }
            cleanupPhoneConnection();
        });

        phoneSocket.on('error', (err) => {
            console.warn(`[PC] Direct dial notice (${err.message}). Standing by for inbound connection...`);
            cleanupPhoneConnection();
        });

    } catch (error) {
        console.warn('[PC] Direct dial probe notice:', error.message);
        cleanupPhoneConnection();
    }
}

function disconnectFromPhone() {
    isExplicitlyDisconnected = true;
    if (autoReconnectTimer) {
        clearTimeout(autoReconnectTimer);
        autoReconnectTimer = null;
    }
    if (phoneSocket) {
        try {
            phoneSocket.send(JSON.stringify({ type: 'session_close' }));
            phoneSocket.close();
        } catch (_) {}
    }
    cleanupPhoneConnection();
}

function cleanupPhoneConnection() {
    if (activeMkvWriter) {
        stopServerRecording();
    }
    if (activeWavWriter) {
        stopServerMicRecording();
    }
    if (activeCameraMkvWriter) {
        stopServerCameraRecording();
    }
    if (taskbarSyncTimer) {
        clearInterval(taskbarSyncTimer);
        taskbarSyncTimer = null;
    }
    stopPcScreenStreaming();

    phoneSocket = null;

    if (autoReconnectTimer) {
        clearTimeout(autoReconnectTimer);
        autoReconnectTimer = null;
    }

    if (!activePhoneWs || activePhoneWs.readyState !== WebSocket.OPEN) {
        connectionState = 'DISCONNECTED';
        broadcastToBrowsers({ type: 'status_change', state: connectionState });
    }
}

function sendToPhone(message) {
    if (phoneSocket && phoneSocket.readyState === WebSocket.OPEN) {
        phoneSocket.send(JSON.stringify(message));
        return true;
    }
    broadcastToPhoneRemote(message);
    return true;
}

function requestTelemetry() {
    return sendToPhone({ type: 'get_telemetry' });
}

// Handle incoming messages from Android Phone
function handlePhoneMessage(msg, ws) {
    const action = msg.action || msg.type;

    if (action && (action.startsWith('pc_') || action === 'ping' || action === 'start_pc_screen_stream')) {
        lastRemoteStreamActivity = Date.now();
    }

    if (action === 'ping') {
        if (ws && ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() })); } catch (_) {}
        } else {
            broadcastToPhoneRemote({ type: 'pong', timestamp: Date.now() });
        }
        return;
    }

    const senderDevId = (ws && ws.deviceId) || (activePhoneWs && activePhoneWs.deviceId);

    switch (msg.type) {
        case 'telemetry':
            telemetryCache = msg.data;
            lastTelemetryTime = Date.now();
            if (senderDevId) {
                if (!connectedPhones.has(senderDevId) || connectedPhones.get(senderDevId)?.ws !== ws) {
                    if (ws && ws.readyState === WebSocket.OPEN) {
                        connectedPhones.set(senderDevId, {
                            id: senderDevId,
                            ws: ws,
                            name: ws.deviceName || 'Android Device',
                            model: ws.deviceModel || 'Android',
                            ip: ws.deviceIp || (ws.isLan ? ws.cleanIp : 'Cloudflare WAN'),
                            isLan: !!ws.isLan,
                            rtt: lastPhoneRttMs > 0 ? lastPhoneRttMs : 15,
                            telemetry: telemetryCache || {},
                            connectedAt: Date.now()
                        });
                    }
                }
                if (connectedPhones.has(senderDevId)) {
                    connectedPhones.get(senderDevId).telemetry = telemetryCache;
                    if (msg.accessibility !== undefined) {
                        connectedPhones.get(senderDevId).accessibility = msg.accessibility;
                    }
                    if (msg.isLocked !== undefined || msg.data?.isLocked !== undefined) {
                        connectedPhones.get(senderDevId).isLocked = msg.isLocked !== undefined ? !!msg.isLocked : !!msg.data?.isLocked;
                        connectedPhones.get(senderDevId).isScreenOn = msg.isScreenOn !== undefined ? !!msg.isScreenOn : (msg.data?.isScreenOn !== undefined ? !!msg.data.isScreenOn : true);
                        connectedPhones.get(senderDevId).activeApp = msg.activeApp || msg.data?.activeApp || (connectedPhones.get(senderDevId).isLocked ? 'Lock Screen' : 'Home Screen');
                        connectedPhones.get(senderDevId).activePackage = msg.activePackage || msg.data?.activePackage || '';
                    }
                }
            }
            if (senderDevId && knownDeviceRegistry.has(senderDevId)) {
                const reg = knownDeviceRegistry.get(senderDevId);
                reg.telemetry = telemetryCache;
                reg.lastSeen = Date.now();
                if (msg.isLocked !== undefined || msg.data?.isLocked !== undefined) {
                    reg.isLocked = msg.isLocked !== undefined ? !!msg.isLocked : !!msg.data?.isLocked;
                    reg.isScreenOn = msg.isScreenOn !== undefined ? !!msg.isScreenOn : (msg.data?.isScreenOn !== undefined ? !!msg.data.isScreenOn : true);
                    reg.activeApp = msg.activeApp || msg.data?.activeApp || (reg.isLocked ? 'Lock Screen' : 'Home Screen');
                    reg.activePackage = msg.activePackage || msg.data?.activePackage || '';
                }
                saveFleetRegistry();
            }
            if (connectionState !== 'CONNECTED' || !activePhoneWs || activePhoneWs.readyState !== WebSocket.OPEN) {
                connectionState = 'CONNECTED';
                if (ws && ws.readyState === WebSocket.OPEN) {
                    activePhoneWs = ws;
                }
                broadcastToBrowsers({
                    type: 'status_change',
                    state: 'CONNECTED',
                    phoneConfig: { ...getSafePhoneConfig(), ip: (ws && ws.isLan) ? ws.cleanIp : (phoneConfig.lanIp || getEffectiveConnectUrl() || 'WAN Tunnel'), isTunnel: !(ws && ws.isLan) }
                });
            }
            console.log(`[PC] Received telemetry update from phone (${senderDevId || 'active'})`);
            broadcastToBrowsers({
                type: 'telemetry_update',
                deviceId: senderDevId,
                telemetry: telemetryCache,
                accessibility: msg.accessibility,
                isLocked: msg.isLocked !== undefined ? !!msg.isLocked : (msg.data?.isLocked !== undefined ? !!msg.data.isLocked : false),
                isScreenOn: msg.isScreenOn !== undefined ? !!msg.isScreenOn : (msg.data?.isScreenOn !== undefined ? !!msg.data.isScreenOn : true),
                activeApp: msg.activeApp || msg.data?.activeApp || 'Home Screen',
                activePackage: msg.activePackage || msg.data?.activePackage || '',
                timestamp: lastTelemetryTime
            });
            broadcastFleetUpdate();
            break;

        case 'device_state_update':
            if (senderDevId) {
                const isLocked = !!msg.isLocked;
                const isScreenOn = (msg.isScreenOn !== undefined) ? !!msg.isScreenOn : true;
                const activeApp = msg.activeApp || (isLocked ? 'Lock Screen' : 'Home Screen');
                const activePkg = msg.activePackage || '';

                if (connectedPhones.has(senderDevId)) {
                    const dev = connectedPhones.get(senderDevId);
                    dev.isLocked = isLocked;
                    dev.isScreenOn = isScreenOn;
                    dev.activeApp = activeApp;
                    dev.activePackage = activePkg;
                    dev.lastSeen = Date.now();
                    if (dev.telemetry) {
                        dev.telemetry.isLocked = isLocked;
                        dev.telemetry.isScreenOn = isScreenOn;
                        dev.telemetry.activeApp = activeApp;
                        dev.telemetry.activePackage = activePkg;
                    }
                }
                if (knownDeviceRegistry.has(senderDevId)) {
                    const reg = knownDeviceRegistry.get(senderDevId);
                    reg.isLocked = isLocked;
                    reg.isScreenOn = isScreenOn;
                    reg.activeApp = activeApp;
                    reg.activePackage = activePkg;
                    reg.lastSeen = Date.now();
                    saveFleetRegistry();
                }
                console.log(`[PC] 📱 Device State (${senderDevId}): ${isLocked ? 'Locked' : 'Unlocked'} • ${activeApp}`);
                broadcastToBrowsers({
                    type: 'device_state_update',
                    deviceId: senderDevId,
                    isLocked: isLocked,
                    isScreenOn: isScreenOn,
                    activeApp: activeApp,
                    activePackage: activePkg
                });
                broadcastFleetUpdate();
            }
            break;

        case 'screen_metrics':
            if (msg.screenWidth) phoneScreenWidth = msg.screenWidth;
            if (msg.screenHeight) phoneScreenHeight = msg.screenHeight;
            broadcastToBrowsers({
                type: 'screen_metrics',
                screenWidth: phoneScreenWidth,
                screenHeight: phoneScreenHeight
            });
            break;

        case 'skeleton_tree':
            currentSkeletonTree = msg.tree;
            if (msg.screenWidth) phoneScreenWidth = msg.screenWidth;
            if (msg.screenHeight) phoneScreenHeight = msg.screenHeight;
            broadcastToBrowsers({
                type: 'skeleton_update',
                tree: msg.tree,
                screenWidth: phoneScreenWidth,
                screenHeight: phoneScreenHeight
            });
            break;

        case 'skeleton_error':
            if (lastSkeletonErrorMsg !== msg.message || Date.now() - lastSkeletonErrorLogTime > 30000) {
                lastSkeletonErrorMsg = msg.message;
                lastSkeletonErrorLogTime = Date.now();
                console.log('[PC] Skeleton Notice from Phone:', msg.message);
            }
            broadcastToBrowsers({
                type: 'skeleton_error',
                message: msg.message
            });
            break;

        case 'incoming_sms':
            console.log(`[PC] Incoming SMS from ${msg.sender}: ${msg.body}`);
            smsHistoryCache.unshift(msg);
            broadcastToBrowsers({
                type: 'sms_alert',
                sms: msg
            });
            break;

        case 'contacts_list':
            contactsCache = msg.contacts || [];
            console.log(`[PC] Cached ${contactsCache.length} contacts from phone`);
            broadcastToBrowsers({
                type: 'contacts_update',
                contacts: contactsCache
            });
            break;

        case 'sms_list':
            smsHistoryCache = msg.messages || [];
            console.log(`[PC] Received SMS history (${smsHistoryCache.length} messages) from phone`);
            broadcastToBrowsers({
                type: 'sms_history',
                messages: smsHistoryCache
            });
            break;

        case 'sms_send_status':
            if (msg.success && msg.recipient && msg.message) {
                const cleanRec = (msg.recipient || '').replace(/\D/g, '');
                const cleanBody = (msg.message || '').trim();
                const now = Date.now();
                const isDuplicate = smsHistoryCache.some(existing => {
                    const exRec = (existing.sender || existing.address || '').replace(/\D/g, '');
                    const sameRec = exRec && cleanRec && (exRec.endsWith(cleanRec) || cleanRec.endsWith(exRec));
                    const sameBody = (existing.body || existing.message || '').trim() === cleanBody;
                    const isRecent = Math.abs(now - (existing.date || 0)) < 15000;
                    return sameRec && sameBody && isRecent;
                });

                if (!isDuplicate) {
                    const sentEntry = {
                        sender: msg.recipient,
                        body: msg.message,
                        date: now,
                        type: 'sent'
                    };
                    smsHistoryCache.unshift(sentEntry);
                    console.log(`[PC] SMS successfully sent to ${msg.recipient}. Recorded in history.`);
                } else {
                    console.log(`[PC] Suppressed duplicate SMS send status record for ${msg.recipient}`);
                }
            }
            broadcastToBrowsers(msg);
            break;

        case 'file_list':
            broadcastToBrowsers({
                type: 'file_list',
                path: msg.path,
                files: msg.files,
                allFilesAccess: msg.allFilesAccess
            });
            break;

        case 'phone_file_upload_status':
            broadcastToBrowsers(msg);
            break;

        case 'phone_audio_status':
            console.log(`[PC] 🎵 Phone audio status: ${msg.status} ${msg.name || ''}`);
            broadcastToBrowsers(msg);
            break;

        case 'phone_file_download_meta':
            if (msg.downloadId && activePhoneFileDownloads.has(msg.downloadId)) {
                const dl = activePhoneFileDownloads.get(msg.downloadId);
                if (!msg.success) {
                    if (!dl.res.headersSent) {
                        dl.res.status(404).send(msg.error || 'File not found on device');
                    }
                    if (dl.timer) clearTimeout(dl.timer);
                    activePhoneFileDownloads.delete(msg.downloadId);
                } else {
                    const ext = path.extname(dl.fileName).replace('.', '').toLowerCase();
                    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
                    const headers = {
                        'Content-Type': contentType
                    };
                    if (msg.fileSize && Number(msg.fileSize) > 0) {
                        headers['Content-Length'] = msg.fileSize;
                    }
                    if (dl.isInline) {
                        headers['Content-Disposition'] = 'inline';
                    } else {
                        headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(dl.fileName)}"`;
                    }
                    dl.res.writeHead(200, headers);
                    dl.totalSize = msg.fileSize;
                }
            }
            break;

        case 'phone_file_download_chunk':
            if (msg.downloadId && activePhoneFileDownloads.has(msg.downloadId)) {
                const dl = activePhoneFileDownloads.get(msg.downloadId);
                if (msg.error) {
                    console.error(`[PC] Download chunk error for ${msg.downloadId}:`, msg.error);
                    if (!dl.res.headersSent) {
                        dl.res.status(500).send(msg.error);
                    } else {
                        dl.res.end();
                    }
                    if (dl.timer) clearTimeout(dl.timer);
                    activePhoneFileDownloads.delete(msg.downloadId);
                    return;
                }
                // Refresh sliding inactivity timer so large files never abruptly terminate
                if (dl.timer) clearTimeout(dl.timer);
                dl.timer = setTimeout(() => {
                    if (activePhoneFileDownloads.has(msg.downloadId)) {
                        activePhoneFileDownloads.delete(msg.downloadId);
                        if (!dl.res.headersSent) {
                            dl.res.status(504).send('Phone file download stalled');
                        } else {
                            dl.res.end();
                        }
                    }
                }, 60000);

                if (msg.data) {
                    try {
                        const chunkBuf = Buffer.from(msg.data, 'base64');
                        dl.res.write(chunkBuf);
                    } catch (e) {
                        console.error('[PC] Failed writing chunk to response:', e.message);
                    }
                }
                if (msg.isLast) {
                    dl.res.end();
                    if (dl.timer) clearTimeout(dl.timer);
                    activePhoneFileDownloads.delete(msg.downloadId);
                }
            }
            break;


        case 'notification':
        case 'phone_notification':
            const notifItem = addDeviceNotification(senderDevId, msg);
            console.log(`[PC] 🔔 Notification from ${senderDevId || 'phone'}: [${msg.title}] ${msg.body || msg.text || ''}`);
            broadcastToBrowsers({
                type: 'phone_notification',
                deviceId: senderDevId,
                notification: notifItem || msg
            });
            break;

        case 'camera_info':
            console.log(`[PC] 📷 Camera status update: facing=${msg.facing}, streaming=${msg.streaming}`);
            broadcastToBrowsers(msg);
            break;

        case 'camera_inventory':
            console.log(`[PC] 📷 Camera inventory: ${(msg.cameras || []).length} lenses available`);
            broadcastToBrowsers(msg);
            break;

        case 'macro_list': {
            const devKey = senderDevId || getFallbackDeviceId();
            if (!devKey) break;
            const macros = Array.isArray(msg.macros) ? msg.macros : [];
            deviceMacros.set(devKey, macros);
            broadcastToBrowsers({
                type: 'macro_list',
                deviceId: devKey,
                macros: macros
            });
            break;
        }

        case 'macro_save_status':
        case 'macro_status':
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
            break;

        case 'ring_status':
            isPhoneRinging = !!msg.isRinging;
            console.log(`[PC] 🚨 Phone emergency siren status: ${isPhoneRinging ? 'RINGING (Active)' : 'STOPPED'}`);
            broadcastToBrowsers(msg);
            break;

        case 'location_update':
            locationCache = msg;
            console.log(`[PC] 📍 GPS Location update: lat=${msg.latitude}, lon=${msg.longitude}, acc=${msg.accuracy}m, prov=${msg.provider}`);
            broadcastToBrowsers(msg);
            break;

        case 'action_result':
            console.log(`[PC] ✅ Action result from ${senderDevId || 'phone'}: ${msg.action} => success=${msg.success} (${msg.target || ''})${msg.error ? ' [Error: ' + msg.error + ']' : ''}`);
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId
            });
            break;

        case 'mic_audio':
            if (activeWavWriter && msg.data) {
                try {
                    const pcm = Buffer.from(msg.data, 'base64');
                    activeWavWriter.addChunk(pcm);
                } catch (recErr) {
                    console.error('[Mic Recording] Chunk write error:', recErr.message);
                }
            }
            broadcastToBrowsers(msg);
            break;

        default:
            broadcastToBrowsers(msg);
            break;
    }
}

let lastSmsQueryTime = 0;

// Browser connection handling
wssBrowser.on('connection', (ws) => {
    console.log('[PC] Browser connected to local Web Controller');
    
    // Detect if phone remote is active via Cloudflare Tunnel or LAN/VPN
    const isPhoneConnected = !!(activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN);
    const effectiveState = isPhoneConnected ? 'CONNECTED' : (activeProbeTimer ? 'CONNECTING' : 'DISCONNECTED');
    const safeCfg = getSafePhoneConfig();
    const effectivePhoneConfig = isPhoneConnected
        ? { ...safeCfg, ip: phoneConfig.lanIp || activePhoneWs.deviceIp || safeCfg.networkMode, isTunnel: !activePhoneWs.isLan }
        : safeCfg;
    const activeOrFirstDevId = getFallbackDeviceId();

    // Send initial state snapshot
    ws.send(JSON.stringify({
        type: 'initial_state',
        state: effectiveState,
        rtt: lastPhoneRttMs,
        phoneConfig: effectivePhoneConfig,
        setupState: buildSetupStateSnapshot(true),
        telemetry: telemetryCache,
        lastTelemetryTime,
        mode: currentMode,
        quality: streamQuality,
        skeletonTree: currentSkeletonTree,
        smsHistory: smsHistoryCache,
        contacts: contactsCache,
        screenWidth: phoneScreenWidth,
        screenHeight: phoneScreenHeight,
        isRinging: isPhoneRinging,
        location: locationCache,
        fleet: getFleetList(),
        blockedDevices: getBlockedDevicesList(),
        activeDeviceId: activePhoneWs ? activePhoneWs.deviceId : null,
        deviceNotifications: Object.fromEntries(deviceNotifications),
        notifications: activeOrFirstDevId ? getDeviceNotifications(activeOrFirstDevId) : [],
        deviceMacros: Object.fromEntries(deviceMacros),
        macros: activeOrFirstDevId ? getDeviceMacros(activeOrFirstDevId) : [],
        isRecording: !!activeMkvWriter,
        recordingStats: activeMkvWriter ? activeMkvWriter.getStats() : null,
        isMicRecording: !!activeWavWriter,
        micRecordingStats: activeWavWriter ? activeWavWriter.getStats() : null,
        isCameraRecording: !!activeCameraMkvWriter,
        cameraRecordingStats: activeCameraMkvWriter ? activeCameraMkvWriter.getStats() : null
    }));

    if (isPhoneConnected) {
        requestTelemetry();
        if (Date.now() - lastSmsQueryTime > 20000) {
            lastSmsQueryTime = Date.now();
            sendToPhone({ action: 'get_sms' });
        }
        if (contactsCache.length === 0) {
            sendToPhone({ action: 'get_contacts' });
        }
        sendToPhone({ action: 'get_screen_metrics' });
        sendToPhone({ action: 'get_macros' });
    }

    ws.on('message', (raw, isBinary) => {
        if (isBinary) {
            // Rendered canvas frame from browser (e.g. skeleton mode recording)
            if (activeMkvWriter) {
                try {
                    activeMkvWriter.addFrame(raw);
                } catch (recErr) {
                    console.error('[Recording] Skeleton canvas frame error:', recErr.message);
                }
            }
            return;
        }
        try {
            const msg = JSON.parse(raw.toString());
            handleBrowserMessage(msg);
        } catch (err) {
            console.error('[PC] Error handling browser message:', err);
        }
    });

    ws.on('close', () => {
        console.log('[PC] Browser tab disconnected.');
        // Debounce auto-stop with a 4-second grace period to prevent momentary tab reloads or inspector disconnects from killing phone feeds
        setTimeout(() => {
            let activeViewers = 0;
            wssBrowser.clients.forEach((c) => {
                if (c.readyState === WebSocket.OPEN) {
                    activeViewers++;
                }
            });
            // Never send stop_stream / pause_stream if any active recording is in progress on the PC server!
            if (activeViewers === 0 && !activeCameraMkvWriter && !activeMkvWriter) {
                console.log('[PC] All browser tabs closed. Sending stop_stream to phone to conserve camera/screen resources...');
                sendToPhone({ action: 'stop_stream' });
                sendToPhone({ action: 'pause_stream' });
            }
        }, 4000);
    });
});

function handleBrowserMessage(msg) {
    switch (msg.action) {
        case 'select_device':
            if (msg.deviceId) {
                preferredActiveDeviceId = msg.deviceId;
                let switched = false;
                if (connectedPhones.has(msg.deviceId)) {
                    const target = connectedPhones.get(msg.deviceId);
                    if (target && target.ws && target.ws.readyState === WebSocket.OPEN) {
                        activePhoneWs = target.ws;
                        switched = true;
                        console.log(`[Fleet] Active device switched by console to: ${target.name} (${target.id})`);
                        broadcastToBrowsers({
                            type: 'status_change',
                            state: 'CONNECTED',
                            phoneConfig: { ...getSafePhoneConfig(), ip: target.ip, isTunnel: !target.isLan }
                        });
                        requestTelemetry();
                        sendToPhone({ action: 'get_screen_metrics' });
                        sendToPhone({ action: 'refresh_skeleton' });
                        sendToPhone({ action: 'get_macros', deviceId: msg.deviceId });
                    }
                }
                if (!switched) {
                    console.log(`[Fleet] Active device targeted by console: ${msg.deviceId} (Standby/Offline)`);
                }
                broadcastFleetUpdate();
                broadcastToBrowsers({
                    type: 'device_selected',
                    deviceId: msg.deviceId,
                    name: (connectedPhones.get(msg.deviceId)?.name || knownDeviceRegistry.get(msg.deviceId)?.name || 'Device'),
                    macros: getDeviceMacros(msg.deviceId)
                });
            }
            break;

        case 'get_fleet':
            broadcastFleetUpdate();
            break;

        case 'get_blocked_devices':
            broadcastBlockedDevices();
            break;

        case 'remove_device': {
            const remId = (msg.deviceId || '').toString().trim();
            if (!remId) break;
            const remEntry = connectedPhones.get(remId) || knownDeviceRegistry.get(remId);
            const remName = (remEntry && (remEntry.name || remEntry.model)) || remId;
            disconnectAndCleanDevice(remId, {
                closeCode: 1000,
                closeReason: 'Removed from Integ®ate-RP fleet'
            });
            console.log(`[Fleet] Removed device ${remName} (${remId}) without blocking future incoming connections.`);
            broadcastToBrowsers({
                type: 'device_removed',
                deviceId: remId,
                name: remName
            });
            break;
        }

        case 'block_device': {
            const blkDevId = (msg.deviceId || '').toString().trim();
            if (!blkDevId) break;
            const liveEntry = connectedPhones.get(blkDevId);
            const regEntry = knownDeviceRegistry.get(blkDevId);
            if (!liveEntry && !regEntry) break;
            const src = liveEntry || regEntry;
            const baseIdentity = (src.identity && typeof src.identity === 'object')
                ? { ...src.identity }
                : extractDeviceIdentity({
                    deviceName: src.name,
                    model: src.model,
                    telemetry: src.telemetry,
                    lanIp: src.ip
                }, src.ip || '');

            const blockKey = baseIdentity.identitySignature || baseIdentity.androidId || baseIdentity.hardwareId || blkDevId;
            const blockRecord = {
                blockId: 'blk_' + crypto.createHash('sha256').update(String(blockKey)).digest('hex').slice(0, 12),
                deviceId: blkDevId,
                name: src.name || baseIdentity.deviceName || 'Android Device',
                model: src.model || baseIdentity.model || 'Android',
                manufacturer: baseIdentity.manufacturer || (src.telemetry && src.telemetry.manufacturer) || '',
                brand: baseIdentity.brand || '',
                device: baseIdentity.device || '',
                hardware: baseIdentity.hardware || '',
                fingerprint: baseIdentity.fingerprint || '',
                androidId: baseIdentity.androidId || '',
                hardwareId: baseIdentity.hardwareId || '',
                identitySignature: baseIdentity.identitySignature || '',
                installUuid: baseIdentity.installUuid || '',
                lastIp: src.ip || baseIdentity.lastIp || '',
                identity: baseIdentity,
                blockedAt: Date.now()
            };

            blockedDevices.set(blockRecord.blockId, blockRecord);
            saveBlockedDevices();

            disconnectAndCleanDevice(blkDevId, {
                closeCode: 4003,
                closeReason: 'Device Blocked',
                blockedPayload: {
                    type: 'pair_response',
                    success: false,
                    blocked: true,
                    blockedNonce: Date.now(),
                    message: 'This device is blocked by the Integ®ate-RP controller.'
                }
            });
            console.log(`[Security] Blocked device ${blockRecord.name} (${blkDevId}, blockId=${blockRecord.blockId}, androidId=${blockRecord.androidId || 'legacy'}).`);
            broadcastBlockedDevices();
            break;
        }

        case 'unblock_device': {
            const targetBlockId = (msg.blockId || '').toString().trim();
            if (!targetBlockId || !blockedDevices.has(targetBlockId)) break;
            const unblocked = blockedDevices.get(targetBlockId);
            blockedDevices.delete(targetBlockId);
            saveBlockedDevices();
            console.log(`[Security] Unblocked device ${unblocked.name || targetBlockId} (${targetBlockId}). Incoming connections allowed again.`);
            broadcastBlockedDevices();
            triggerWakePhoneBeacons();
            break;
        }

        case 'ping_device':
            const targetDevId = msg.deviceId;
            console.log(`[Fleet] 📡 Ping requested for device: ${targetDevId || 'all'}`);
            let targetDev = null;
            let isTargetOnline = false;
            if (targetDevId && connectedPhones.has(targetDevId)) {
                targetDev = connectedPhones.get(targetDevId);
                if (targetDev && targetDev.ws && targetDev.ws.readyState === WebSocket.OPEN) {
                    isTargetOnline = true;
                    activePhoneWs = targetDev.ws; // Automatically target this pinged phone
                    try {
                        targetDev.ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now(), probe: 1 }));
                    } catch (_) {}
                    console.log(`[Fleet] Direct WebSocket ping sent to online device ${targetDev.name} (${targetDevId}) & set as active target`);
                }
            }
            // If target device is not already online (or pinging all), wake it via targeted LAN unicast + WAN broker
            if (!isTargetOnline) {
                triggerWakePhoneBeacons(targetDevId);
            }
            broadcastFleetUpdate();
            broadcastToBrowsers({
                type: 'ping_dispatched',
                deviceId: targetDevId,
                isOnline: isTargetOnline
            });
            break;

        case 'get_notifications': {
            const reqDevId = msg.deviceId || getFallbackDeviceId();
            broadcastToBrowsers({
                type: 'device_notifications',
                deviceId: reqDevId,
                notifications: reqDevId ? getDeviceNotifications(reqDevId) : []
            });
            break;
        }

        case 'clear_notifications':
            if (msg.deviceId) {
                deviceNotifications.set(msg.deviceId, []);
                broadcastToBrowsers({
                    type: 'device_notifications',
                    deviceId: msg.deviceId,
                    notifications: []
                });
            }
            break;

        case 'test_notification': {
            const testDevId = msg.deviceId || getFallbackDeviceId();
            if (!testDevId) break;
            const newNotif = addDeviceNotification(testDevId, {
                packageName: msg.packageName || 'com.integrate.app',
                title: msg.title || 'Integ®ate-RP Ping',
                body: msg.body || `Simulated device notification received at ${new Date().toLocaleTimeString()}`,
                timestamp: Date.now()
            });
            console.log(`[PC] Injected test notification for ${testDevId}: ${newNotif.title}`);
            broadcastToBrowsers({
                type: 'phone_notification',
                deviceId: testDevId,
                notification: newNotif
            });
            break;
        }

        case 'connect':
        case 'save_config':
            if (msg.phoneConfig) {
                const allowed = ['ip', 'port', 'pairingPin', 'ownerName', 'controllerTitle', 'networkMode', 'customPublicUrl', 'tailscaleHost', 'lanIpOverride', 'signalHost', 'firebaseDbHost'];
                for (const k of allowed) {
                    if (msg.phoneConfig[k] !== undefined) phoneConfig[k] = msg.phoneConfig[k];
                }
                saveConfig();
            }
            if (msg.action !== 'save_config') {
                connectToPhone();
            } else {
                broadcastToBrowsers({ type: 'status_change', state: connectionState, phoneConfig: getSafePhoneConfig() });
            }
            break;

        case 'disconnect':
            disconnectFromPhone();
            break;

        case 'wake_phone':
            triggerWakePhoneBeacons();
            break;

        case 'refresh_telemetry':
            requestTelemetry();
            break;

        case 'start_recording':
            startServerRecording();
            break;

        case 'stop_recording':
            stopServerRecording();
            break;

        case 'get_recording_status':
            broadcastToBrowsers({
                type: 'recording_status',
                isRecording: !!activeMkvWriter,
                ...(activeMkvWriter ? activeMkvWriter.getStats() : {})
            });
            break;

        case 'start_mic_recording':
            startServerMicRecording();
            break;

        case 'stop_mic_recording':
            stopServerMicRecording();
            break;

        case 'get_mic_recording_status':
            broadcastToBrowsers({
                type: 'mic_recording_status',
                isRecording: !!activeWavWriter,
                ...(activeWavWriter ? activeWavWriter.getStats() : {})
            });
            break;

        case 'start_camera_recording':
            if (msg.width) lastKnownCameraWidth = parseInt(msg.width, 10);
            if (msg.height) lastKnownCameraHeight = parseInt(msg.height, 10);
            startServerCameraRecording(msg.width, msg.height);
            break;

        case 'stop_camera_recording':
            stopServerCameraRecording();
            break;

        case 'get_camera_recording_status':
            broadcastToBrowsers({
                type: 'camera_recording_status',
                isRecording: !!activeCameraMkvWriter,
                ...(activeCameraMkvWriter ? activeCameraMkvWriter.getStats() : {})
            });
            break;

        case 'set_mode':
            currentMode = msg.mode;
            sendToPhone({
                type: 'set_mode',
                mode: currentMode,
                quality: streamQuality,
                deviceId: msg.deviceId
            });
            broadcastToBrowsers({ type: 'mode_changed', mode: currentMode });
            break;

        case 'set_quality':
            streamQuality = { ...streamQuality, ...msg.quality };
            sendToPhone({
                type: 'set_quality',
                quality: streamQuality
            });
            broadcastToBrowsers({ type: 'quality_changed', quality: streamQuality });
            break;

        // Forward interaction actions directly to the phone
        case 'wake_and_unlock':
        case 'wake_screen':
        case 'key_nav': {
            sendToPhone(msg);
            const isWakeCommand = msg.action === 'wake_and_unlock' ||
                msg.action === 'wake_screen' ||
                (msg.action === 'key_nav' && String(msg.key || '').toUpperCase() === 'WAKE');
            if (isWakeCommand) {
                const targetOnline = (msg.deviceId && connectedPhones.has(msg.deviceId) && connectedPhones.get(msg.deviceId)?.ws?.readyState === WebSocket.OPEN) ||
                    (activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) ||
                    (phoneSocket && phoneSocket.readyState === WebSocket.OPEN);
                if (!targetOnline) {
                    triggerWakePhoneBeacons(msg.deviceId);
                }
            }
            break;
        }
        case 'refresh_skeleton':
        case 'get_skeleton_tree':
        case 'touch_tap':
        case 'touch_swipe':
        case 'input_text':
            sendToPhone(msg);
            break;
        case 'open_url':
        case 'make_call':
            console.log(`[Gateway] 🚀 Dispatching ${msg.action} to ${msg.deviceId || 'active phone'}: ${msg.url || msg.number}`);
            sendToPhone(msg);
            break;
        case 'get_sms':
        case 'send_sms':
        case 'get_contacts':
                case 'phone_file_upload_start':
        case 'phone_file_upload_chunk':
        case 'phone_file_upload_complete':
        case 'cancel_phone_file_upload':
            sendToPhone(msg);
            break;
        case 'file_copy':
        case 'file_move':
        case 'file_delete':
        case 'file_rename':
        case 'install_apk':
        case 'set_wallpaper':
        case 'play_phone_audio':
        case 'stop_phone_audio':
            sendToPhone(msg);
            break;
        case 'list_dir':
        case 'switch_camera':
        case 'toggle_torch':
        case 'start_mic_stream':
        case 'stop_mic_stream':
        case 'speaker_audio':
        case 'set_speaker_volume':
        case 'play_chime':
        case 'get_location':
        case 'ring_phone':
        case 'stop_ring_phone':
        case 'set_screen_black':
            sendToPhone(msg);
            break;

        case 'stop_stream':
        case 'pause_stream':
        case 'resume_stream':
        case 'get_macros':
        case 'save_macro':
        case 'delete_macro':
        case 'run_macro':
        case 'stop_macro':
            sendToPhone(msg);
            break;

        default:
            console.log('[PC] Unknown action from browser:', msg.action);
            break;
    }
}

// REST APIs
app.get('/api/status', (req, res) => {
    res.json({
        state: connectionState,
        phoneConfig: getSafePhoneConfig(),
        telemetry: telemetryCache,
        lastTelemetryTime,
        mode: currentMode,
        quality: streamQuality
    });
});

app.get('/api/location', (req, res) => {
    res.json(locationCache || { success: false, error: 'No location ping recorded yet' });
});

app.post('/api/config', (req, res) => {
    if (!isLocalRequest(req)) {
        return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    if (req.body.ip) phoneConfig.ip = req.body.ip;
    if (req.body.port) phoneConfig.port = req.body.port;
    if (req.body.token) phoneConfig.token = req.body.token;
    saveConfig();
    res.json({ success: true, phoneConfig: getSafePhoneConfig() });
    if (phoneConfig.ip && connectionState !== 'CONNECTED' && connectionState !== 'CONNECTING') {
        connectToPhone();
    }
});

app.get('/api/setup/qr.svg', async (req, res) => {
    const canSeeSecrets = isLocalRequest(req) || (req.headers['x-device-token'] && phoneConfig.deviceToken && req.headers['x-device-token'].trim() === phoneConfig.deviceToken.trim());
    if (!canSeeSecrets) {
        return res.status(403).send('QR code with pairing PIN is only available from local console');
    }
    const text = (typeof req.query.text === 'string' && req.query.text.trim()) ? req.query.text.trim() : buildPairingQrPayload(true);
    if (!QRCode) {
        return res.status(501).send('QR module not installed');
    }
    try {
        const svg = await QRCode.toString(text, {
            type: 'svg',
            margin: 2,
            width: 220,
            color: { dark: '#090A0E', light: '#FFFFFF' }
        });
        res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(svg);
    } catch (err) {
        res.status(500).send('QR generation error');
    }
});

// Quick Tunnel & Pairing Token Info (Supports Cloudflare, Tunnel, and legacy WebRTC paths)
app.get(['/api/cloudflare-info', '/api/tunnel-info', '/api/webrtc-info'], (req, res) => {
    res.json({
        pairingPin: phoneConfig.pairingPin,
        deviceToken: phoneConfig.deviceToken,
        fps: 30,
        pcName: os.hostname(),
        tunnelUrl: activeTunnelUrl,
        isConnected: !!(activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN)
    });
});

app.post(['/api/tunnel-reset-token', '/api/cloudflare-reset-token', '/api/webrtc-reset-token'], (req, res) => {
    const canManage = isLocalRequest(req) || (req.headers['x-device-token'] && phoneConfig.deviceToken && req.headers['x-device-token'].trim() === phoneConfig.deviceToken.trim());
    if (!canManage) {
        return res.status(403).json({ success: false, error: 'Setup modifications allowed from local console only' });
    }
    phoneConfig.deviceToken = generateRandomToken('integrate_tok_');
    phoneConfig.pairingPin = generateRandomPin();
    saveConfig();
    console.log(`[PC] Security tokens reset. New 1-Time PIN: ${phoneConfig.pairingPin}`);
    broadcastToBrowsers({
        type: 'setup_updated',
        setupState: buildSetupStateSnapshot(true)
    });
    broadcastToBrowsers({
        type: 'status_change',
        state: connectionState,
        phoneConfig: getSafePhoneConfig()
    });
    res.json({
        success: true,
        pairingPin: phoneConfig.pairingPin,
        deviceToken: phoneConfig.deviceToken,
        setupState: buildSetupStateSnapshot(true)
    });
});

// First-Run Setup & Multi-Network Configuration REST Endpoints
app.get('/api/setup/state', (req, res) => {
    const canSeeSecrets = isLocalRequest(req) || (req.headers['x-device-token'] && phoneConfig.deviceToken && req.headers['x-device-token'].trim() === phoneConfig.deviceToken.trim());
    res.json({
        success: true,
        ...buildSetupStateSnapshot(canSeeSecrets)
    });
});

app.post('/api/setup/configure', (req, res) => {
    const canManage = isLocalRequest(req) || (req.headers['x-device-token'] && phoneConfig.deviceToken && req.headers['x-device-token'].trim() === phoneConfig.deviceToken.trim());
    if (!canManage) {
        return res.status(403).json({ success: false, error: 'Configuration updates allowed from localhost only' });
    }

    const body = req.body || {};
    const prevMode = phoneConfig.networkMode;
    const prevToken = phoneConfig.cloudflareTunnelToken;
    const prevPin = phoneConfig.pairingPin;
    const prevSignal = getSignalHost();
    const prevFb = getFirebaseDbHost();

    if (typeof body.ownerName === 'string') {
        phoneConfig.ownerName = body.ownerName.trim().slice(0, 48);
    }
    if (typeof body.controllerTitle === 'string' && body.controllerTitle.trim()) {
        phoneConfig.controllerTitle = body.controllerTitle.trim().slice(0, 48);
    }
    if (body.pairingPin !== undefined) {
        const cleanPin = String(body.pairingPin).replace(/\D/g, '');
        if (cleanPin.length !== 6) {
            return res.status(400).json({ success: false, error: 'Pairing PIN must be exactly 6 digits' });
        }
        phoneConfig.pairingPin = cleanPin;
    }
    if (body.networkMode && VALID_NETWORK_MODES.has(body.networkMode)) {
        phoneConfig.networkMode = body.networkMode;
    }
    if (typeof body.customPublicUrl === 'string') {
        phoneConfig.customPublicUrl = normalizeUrlInput(body.customPublicUrl);
    }
    if (typeof body.cloudflareTunnelToken === 'string' && body.cloudflareTunnelToken.trim() !== '***UNCHANGED***') {
        phoneConfig.cloudflareTunnelToken = body.cloudflareTunnelToken.trim();
    }
    if (typeof body.tailscaleHost === 'string') {
        phoneConfig.tailscaleHost = body.tailscaleHost.trim();
    }
    if (typeof body.lanIpOverride === 'string') {
        phoneConfig.lanIpOverride = body.lanIpOverride.trim();
    }
    if (typeof body.signalHost === 'string') {
        phoneConfig.signalHost = sanitizeHostInput(body.signalHost);
    }
    if (typeof body.firebaseDbHost === 'string') {
        phoneConfig.firebaseDbHost = sanitizeHostInput(body.firebaseDbHost);
    }
    phoneConfig.setupCompleted = true;
    saveConfig();

    const modeChanged = prevMode !== phoneConfig.networkMode || prevToken !== phoneConfig.cloudflareTunnelToken;
    const relayChanged = prevPin !== phoneConfig.pairingPin || prevSignal !== getSignalHost() || prevFb !== getFirebaseDbHost();

    if (modeChanged) {
        applyNetworkModeEngine();
    }
    if (relayChanged || modeChanged) {
        initSignaling();
        publishTunnelToBroker(true);
    }

    const setupState = buildSetupStateSnapshot(true);
    broadcastToBrowsers({ type: 'setup_updated', setupState });
    broadcastToBrowsers({ type: 'status_change', state: connectionState, phoneConfig: getSafePhoneConfig() });
    res.json({ success: true, setupState });
});

app.post('/api/setup/download-cloudflared', async (req, res) => {
    const canManage = isLocalRequest(req) || (req.headers['x-device-token'] && phoneConfig.deviceToken && req.headers['x-device-token'].trim() === phoneConfig.deviceToken.trim());
    if (!canManage) {
        return res.status(403).json({ success: false, error: 'Downloads allowed from localhost only' });
    }
    try {
        const result = await downloadCloudflaredBinary();
        const setupState = buildSetupStateSnapshot(true);
        broadcastToBrowsers({ type: 'setup_updated', setupState });
        if ((phoneConfig.networkMode === 'cloudflare_quick' || phoneConfig.networkMode === 'cloudflare_named') && !cloudflaredProc) {
            initCloudflareTunnel();
        }
        res.json({ success: true, ...result, setupState });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Quick APK download endpoint for easy installation on phone
app.get(['/download/app.apk', '/app-debug.apk', '/testcnnct.apk', '/integrate-rp.apk'], (req, res) => {
    const apkPath = path.resolve(__dirname, '..', 'android-app', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
    if (fs.existsSync(apkPath)) {
        res.download(apkPath, req.path.includes('integrate') ? 'integrate-rp.apk' : 'testcnnct.apk');
    } else {
        res.status(404).send('APK not found. Please build first.');
    }
});

// Proxy file download from phone to browser with range support and WebSocket fallback
app.get('/api/download', (req, res) => {
    const filePath = req.query.path;
    const fileName = req.query.name || path.basename(filePath) || 'download';
    const isInline = req.query.inline === 'true';
    if (!filePath) {
        return res.status(400).send('Missing path parameter');
    }

    if (!isInline) {
        recordDownloadHistory({ name: fileName, path: filePath });
    }

    // Determine target device and socket (prefer specific deviceId if requested)
    let targetWs = null;
    const reqDevId = req.query.deviceId;
    if (reqDevId && connectedPhones.has(reqDevId)) {
        const pEntry = connectedPhones.get(reqDevId);
        if (pEntry && pEntry.ws && pEntry.ws.readyState === WebSocket.OPEN) {
            targetWs = pEntry.ws;
        }
    }
    if (!targetWs || targetWs.readyState !== WebSocket.OPEN) {
        targetWs = activePhoneWs;
    }
    if (!targetWs || targetWs.readyState !== WebSocket.OPEN) {
        for (const [id, entry] of connectedPhones.entries()) {
            if (entry && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
                targetWs = entry.ws;
                break;
            }
        }
    }

    // Check if we have a direct LAN IP for this target
    let lanIp = null;
    if (targetWs && targetWs.isLan && targetWs.cleanIp && /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(targetWs.cleanIp)) {
        lanIp = targetWs.cleanIp;
    } else if (targetWs && targetWs.deviceId && connectedPhones.has(targetWs.deviceId)) {
        const phoneEntry = connectedPhones.get(targetWs.deviceId);
        if (phoneEntry && phoneEntry.isLan && phoneEntry.ip && /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(phoneEntry.ip)) {
            lanIp = phoneEntry.ip;
        }
    } else if (phoneConfig.ip && /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(phoneConfig.ip) && phoneConfig.ip !== '127.0.0.1') {
        lanIp = phoneConfig.ip;
    }

    // Function to stream over WebSocket fallback
    const startWebSocketDownload = () => {
        if (!targetWs || targetWs.readyState !== WebSocket.OPEN) {
            return res.status(503).send('No connected phone available for file download');
        }
        const downloadId = 'dl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
        const timeoutTimer = setTimeout(() => {
            if (activePhoneFileDownloads.has(downloadId)) {
                activePhoneFileDownloads.delete(downloadId);
                if (!res.headersSent) {
                    res.status(504).send('Phone file download timed out');
                } else {
                    res.end();
                }
            }
        }, 60000); // 60s timeout for large file stall

        activePhoneFileDownloads.set(downloadId, {
            req,
            res,
            fileName,
            isInline,
            timer: timeoutTimer,
            targetWs
        });

        req.on('close', () => {
            if (activePhoneFileDownloads.has(downloadId)) {
                clearTimeout(timeoutTimer);
                activePhoneFileDownloads.delete(downloadId);
                if (targetWs && targetWs.readyState === WebSocket.OPEN) {
                    try {
                        targetWs.send(JSON.stringify({
                            action: 'phone_file_download_cancel',
                            downloadId
                        }));
                    } catch (_) {}
                }
            }
        });

        try {
            targetWs.send(JSON.stringify({
                action: 'phone_file_download_request',
                downloadId: downloadId,
                path: filePath
            }));
        } catch (err) {
            clearTimeout(timeoutTimer);
            activePhoneFileDownloads.delete(downloadId);
            if (!res.headersSent) {
                res.status(500).send('Failed to send download request to phone: ' + err.message);
            }
        }
    };

    // If LAN IP is available, attempt direct Ktor HTTP connection with 1500ms timeout
    if (lanIp) {
        const phoneUrl = `http://${lanIp}:${phoneConfig.port}/api/files/download?path=${encodeURIComponent(filePath)}`;
        const options = {
            headers: {},
            timeout: 1500
        };
        if (req.headers.range) {
            options.headers['Range'] = req.headers.range;
        }

        let fallbackTriggered = false;
        const proxyReq = http.get(phoneUrl, options, (proxyRes) => {
            if (proxyRes.statusCode >= 400 && proxyRes.statusCode !== 416) {
                // If LAN HTTP returned 404 or server error, fallback to WebSocket
                if (!fallbackTriggered) {
                    fallbackTriggered = true;
                    return startWebSocketDownload();
                }
            }
            const headers = { ...proxyRes.headers };
            const ext = path.extname(fileName).replace('.', '').toLowerCase();
            if (isInline) {
                headers['Content-Disposition'] = 'inline';
                if (!headers['content-type'] || headers['content-type'] === 'application/octet-stream') {
                    if (MIME_TYPES[ext]) headers['Content-Type'] = MIME_TYPES[ext];
                }
            } else {
                headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(fileName)}"`;
            }
            res.writeHead(proxyRes.statusCode, headers);
            proxyRes.pipe(res);
        });

        proxyReq.on('timeout', () => {
            proxyReq.destroy();
            if (!fallbackTriggered && !res.headersSent) {
                fallbackTriggered = true;
                console.log(`[PC] LAN HTTP download timed out to ${lanIp}, falling back to WebSocket tunnel`);
                startWebSocketDownload();
            }
        });

        proxyReq.on('error', (err) => {
            if (!fallbackTriggered && !res.headersSent) {
                fallbackTriggered = true;
                console.log(`[PC] LAN HTTP download failed (${err.message}) to ${lanIp}, falling back to WebSocket tunnel`);
                startWebSocketDownload();
            }
        });
    } else {
        // No LAN IP, use WebSocket streaming directly (e.g. over Cloudflare WAN Tunnel)
        startWebSocketDownload();
    }
});

// Helper: Enumerate Windows Drives (C:\, D:\, etc.)
function getWindowsDrives() {
    const drives = [];
    for (let i = 65; i <= 90; i++) {
        const letter = String.fromCharCode(i);
        const drivePath = `${letter}:\\`;
        try {
            if (fs.existsSync(drivePath)) {
                let totalBytes = 0;
                let freeBytes = 0;
                try {
                    if (typeof fs.statfsSync === 'function') {
                        const stat = fs.statfsSync(drivePath);
                        totalBytes = stat.blocks * stat.bsize;
                        freeBytes = stat.bfree * stat.bsize;
                    }
                } catch (_) {}

                drives.push({
                    name: `Local Disk (${letter}:)`,
                    path: drivePath,
                    isDirectory: true,
                    isDrive: true,
                    size: totalBytes,
                    freeBytes: freeBytes,
                    totalBytes: totalBytes,
                    mtime: Date.now(),
                    ext: ''
                });
            }
        } catch (_) {}
    }
    return drives;
}

// ZArchiver-Style PC File Explorer Endpoint
app.get('/api/pc/files', requireDeviceAuth, (req, res) => {
    let reqPath = req.query.path;
    if (!reqPath || reqPath === 'root' || reqPath === '/' || reqPath === '') {
        return res.json({
            currentPath: '',
            parentPath: null,
            isRoot: true,
            items: getWindowsDrives()
        });
    }

    try {
        reqPath = path.resolve(reqPath);
        if (!fs.existsSync(reqPath)) {
            return res.status(404).json({ error: 'Path not found' });
        }

        const stat = fs.statSync(reqPath);
        if (!stat.isDirectory()) {
            return res.status(400).json({ error: 'Path is not a directory' });
        }

        const entries = fs.readdirSync(reqPath, { withFileTypes: true });
        const items = [];

        for (const entry of entries) {
            try {
                const itemPath = path.join(reqPath, entry.name);
                const isDir = entry.isDirectory();
                let size = 0;
                let mtime = Date.now();
                try {
                    const s = fs.statSync(itemPath);
                    size = s.size;
                    mtime = s.mtimeMs;
                } catch (_) {}

                items.push({
                    name: entry.name,
                    path: itemPath,
                    isDirectory: isDir,
                    size: size,
                    mtime: mtime,
                    ext: isDir ? '' : path.extname(entry.name).toLowerCase().replace('.', '')
                });
            } catch (_) {}
        }

        // Sort: directories first alphabetically, then files alphabetically
        items.sort((a, b) => {
            if (a.isDirectory && !b.isDirectory) return -1;
            if (!a.isDirectory && b.isDirectory) return 1;
            return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
        });

        // Determine parent path
        let parentPath = path.dirname(reqPath);
        if (parentPath === reqPath) {
            parentPath = '';
        }

        res.json({
            currentPath: reqPath,
            parentPath: parentPath,
            isRoot: false,
            items
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PC File Download Endpoint with HTTP Range (206) support
app.get(['/api/pc/download', '/api/pc/files/download'], requireDeviceAuth, (req, res) => {
    const filePath = req.query.path;
    if (!filePath || !fs.existsSync(filePath)) {
        return res.status(404).send('File not found');
    }

    try {
        const stat = fs.statSync(filePath);
        if (stat.isDirectory()) {
            return res.status(400).send('Cannot download a directory');
        }

        const fileName = path.basename(filePath);
        const fileSize = stat.size;
        const range = req.headers.range;

        if (range) {
            const parts = range.replace(/bytes=/, '').split('-');
            const start = parseInt(parts[0], 10);
            const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
            const chunksize = (end - start) + 1;
            const file = fs.createReadStream(filePath, { start, end });
            const head = {
                'Content-Range': `bytes ${start}-${end}/${fileSize}`,
                'Accept-Ranges': 'bytes',
                'Content-Length': chunksize,
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${encodeURIComponent(fileName)}"`
            };
            res.writeHead(206, head);
            file.pipe(res);
        } else {
            const head = {
                'Content-Length': fileSize,
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${encodeURIComponent(fileName)}"`,
                'Accept-Ranges': 'bytes'
            };
            res.writeHead(200, head);
            fs.createReadStream(filePath).pipe(res);
        }
    } catch (err) {
        if (!res.headersSent) {
            res.status(500).send(err.message);
        }
    }
});

// Pure WebRTC P2P Chunked File Download Transfer
const activeFileDownloads = new Map();
const activePhoneToPcUploads = new Map();

async function handleP2PFileDownload(msg) {
    const downloadId = msg.downloadId;
    const reqPath = msg.path;
    if (!downloadId || !reqPath) return;

    activeFileDownloads.set(downloadId, true);

    try {
        const resolved = path.resolve(reqPath);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
            broadcastToPhoneRemote({
                type: 'file_download_error',
                downloadId,
                error: 'File does not exist or is not a regular file'
            });
            activeFileDownloads.delete(downloadId);
            return;
        }

        const stat = fs.statSync(resolved);
        const totalSize = stat.size;
        const fileName = path.basename(resolved);

        console.log(`[Integ®ate-RP] 🚀 Starting P2P file download: ${fileName} (${totalSize} bytes, ID: ${downloadId})`);

        broadcastToPhoneRemote({
            type: 'file_download_start',
            downloadId,
            fileName,
            totalSize
        });

        const CHUNK_SIZE = 24576; // 24KB raw -> ~32.7KB base64 (well under 64KB DataChannel limit)
        const fd = fs.openSync(resolved, 'r');
        let offset = 0;
        const buf = Buffer.alloc(CHUNK_SIZE);

        while (offset < totalSize) {
            if (activeFileDownloads.get(downloadId) === false) {
                console.log(`[Integ®ate-RP] ⏹ Download cancelled by phone: ${fileName}`);
                break;
            }

            // Flow control: If WebSocket buffer is filling up, throttle
            if (activePhoneWs && activePhoneWs.bufferedAmount > 256 * 1024) {
                while (activePhoneWs && activePhoneWs.bufferedAmount > 256 * 1024) {
                    await new Promise(r => setTimeout(r, 15));
                    if (activeFileDownloads.get(downloadId) === false) break;
                }
            }

            const bytesToRead = Math.min(CHUNK_SIZE, totalSize - offset);
            const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, offset);
            if (bytesRead <= 0) break;

            offset += bytesRead;
            const chunkBase64 = buf.subarray(0, bytesRead).toString('base64');

            broadcastToPhoneRemote({
                type: 'file_download_chunk',
                downloadId,
                offset,
                totalSize,
                chunk: chunkBase64
            });

            // Tiny yield every 4 chunks to let node event loop process keep-alives and I/O
            if ((offset / CHUNK_SIZE) % 4 === 0) {
                await new Promise(r => setTimeout(r, 2));
            }
        }

        fs.closeSync(fd);

        if (activeFileDownloads.get(downloadId) !== false) {
            console.log(`[Integ®ate-RP] ✅ P2P file download completed: ${fileName} (${totalSize} bytes)`);
            broadcastToPhoneRemote({
                type: 'file_download_complete',
                downloadId,
                fileName,
                totalSize
            });
        }
    } catch (err) {
        console.error(`[Integ®ate-RP] P2P file download error:`, err);
        broadcastToPhoneRemote({
            type: 'file_download_error',
            downloadId,
            error: err.message
        });
    } finally {
        activeFileDownloads.delete(downloadId);
    }
}

// Launch / Open file directly on Windows PC Desktop
app.post('/api/pc/open', requireDeviceAuth, (req, res) => {
    const filePath = req.query.path || (req.body && req.body.path);
    if (!filePath || !fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'File not found' });
    }
    try {
        child_process.exec(`start "" "${filePath}"`);
        res.json({ success: true, path: filePath });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get installed Start Menu PC apps with high-res icons
app.get('/api/pc/apps', requireDeviceAuth, (req, res) => {
    const cachedPath = path.join(__dirname, '..', 'app_icons', 'installed_apps.json');
    if (fs.existsSync(cachedPath)) {
        try {
            const data = fs.readFileSync(cachedPath, 'utf8').replace(/^\uFEFF/, '');
            return res.type('application/json').send(data);
        } catch (_) {}
    }

    // Return apps list from cache if exists
    setTimeout(() => {
        if (fs.existsSync(cachedPath)) {
            try {
                const data = fs.readFileSync(cachedPath, 'utf8').replace(/^\uFEFF/, '');
                return res.type('application/json').send(data);
            } catch (_) {}
        }
        res.json({ type: 'start_apps', apps: [] });
    }, 600);
});

// =====================================================
// PC Hardware Telemetry Engine (Windows 11 Task Manager)
// =====================================================
let prevCpuTimes = null;
let currentCpuPercent = 0;
let processCountCache = 180;
let batteryInfoCache = { percent: 100, isCharging: true, hasBattery: true };

function updateBatteryTelemetry() {
    // Battery info updated on demand
}
setInterval(updateBatteryTelemetry, 4000);

function getCpuTimes() {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const cpu of cpus) {
        for (const type in cpu.times) {
            total += cpu.times[type];
        }
        idle += cpu.times.idle;
    }
    return { idle, total };
}

function updateCpuUsage() {
    const current = getCpuTimes();
    if (prevCpuTimes) {
        const idleDiff = current.idle - prevCpuTimes.idle;
        const totalDiff = current.total - prevCpuTimes.total;
        if (totalDiff > 0) {
            const usage = Math.round(100 * (1 - idleDiff / totalDiff));
            currentCpuPercent = Math.max(0, Math.min(100, usage));
        }
    }
    prevCpuTimes = current;
}

prevCpuTimes = getCpuTimes();
setInterval(updateCpuUsage, 1000);

function updateProcessCount() {
    child_process.exec('tasklist /NH', (err, stdout) => {
        if (!err && stdout) {
            const lines = stdout.trim().split('\n').filter(l => l.trim().length > 0);
            processCountCache = lines.length;
        }
    });
}
updateProcessCount();
setInterval(updateProcessCount, 10000);

function getHardwareTelemetrySnapshot() {
    const cpus = os.cpus();
    const primaryCpu = cpus[0] || {};
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const memPercent = Math.round((usedMem / totalMem) * 100);

    let diskInfo = {
        name: 'Local Disk (C:)',
        totalGB: '0',
        freeGB: '0',
        usedGB: '0',
        percent: 0,
        fsType: 'NTFS'
    };
    try {
        if (fs.statfsSync) {
            const s = fs.statfsSync('C:\\');
            const totalBytes = s.blocks * s.bsize;
            const freeBytes = s.bfree * s.bsize;
            const usedBytes = totalBytes - freeBytes;
            diskInfo = {
                name: 'Local Disk (C:)',
                totalGB: (totalBytes / (1024 ** 3)).toFixed(1),
                freeGB: (freeBytes / (1024 ** 3)).toFixed(1),
                usedGB: (usedBytes / (1024 ** 3)).toFixed(1),
                percent: Math.round((usedBytes / totalBytes) * 100),
                fsType: 'NTFS'
            };
        }
    } catch (_) {}

    const nets = os.networkInterfaces();
    let activeNet = { name: 'Wi-Fi', ip: '127.0.0.1', type: 'Wi-Fi (802.11ac)', status: 'Connected' };
    for (const name of Object.keys(nets)) {
        for (const net of nets[name]) {
            if (!net.internal && net.family === 'IPv4') {
                activeNet = {
                    name,
                    ip: net.address,
                    type: name.toLowerCase().includes('wi-fi') || name.toLowerCase().includes('wireless') ? 'Wi-Fi (802.11ac)' : 'Ethernet',
                    status: 'Operational'
                };
                break;
            }
        }
    }

    const uptimeSec = Math.floor(os.uptime());
    const hours = Math.floor(uptimeSec / 3600);
    const minutes = Math.floor((uptimeSec % 3600) / 60);
    const seconds = uptimeSec % 60;
    const uptimeFormatted = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;

    return {
        timestamp: Date.now(),
        cpu: {
            percent: currentCpuPercent,
            model: primaryCpu.model ? primaryCpu.model.trim() : 'Intel Processor',
            speedGHz: ((primaryCpu.speed || 2400) / 1000).toFixed(2),
            cores: cpus.length,
            logicalProcessors: cpus.length,
            processes: processCountCache,
            threads: processCountCache * 12,
            uptime: uptimeFormatted,
            uptimeSeconds: uptimeSec
        },
        memory: {
            percent: memPercent,
            totalGB: (totalMem / (1024 ** 3)).toFixed(1),
            usedGB: (usedMem / (1024 ** 3)).toFixed(1),
            freeGB: (freeMem / (1024 ** 3)).toFixed(1),
            speedMHz: '3200 MHz',
            slots: '2 of 2'
        },
        disk: diskInfo,
        wifi: activeNet,
        battery: batteryInfoCache
    };
}

// REST Hardware API
app.get('/api/pc/hardware', requireDeviceAuth, (req, res) => {
    res.json(getHardwareTelemetrySnapshot());
});

// =====================================================
// Process Manager Engine (Tasks, CPU, RAM & High-Res Icons)
// =====================================================
let appIconsCache = null;
function loadAppIconsCache() {
    if (appIconsCache) return appIconsCache;
    appIconsCache = {};
    const iconsDir = path.join(__dirname, '..', 'app_icons');
    const cachedPath = path.join(iconsDir, 'installed_apps.json');
    if (fs.existsSync(cachedPath)) {
        try {
            const raw = fs.readFileSync(cachedPath, 'utf8').replace(/^\uFEFF/, '');
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed.apps)) {
                for (const a of parsed.apps) {
                    if (a.path && a.icon) {
                        const base = path.basename(a.path).toLowerCase().replace('.exe', '');
                        appIconsCache[base] = a.icon;
                    }
                    if (a.name && a.icon) {
                        appIconsCache[a.name.toLowerCase()] = a.icon;
                    }
                }
            }
        } catch (_) {}
    }
    // Also load any standalone .png icon files in app_icons directory
    try {
        if (fs.existsSync(iconsDir)) {
            const files = fs.readdirSync(iconsDir);
            for (const f of files) {
                if (f.endsWith('.png')) {
                    const key = f.replace(/\.png$/i, '').toLowerCase();
                    if (!appIconsCache[key]) {
                        const b64 = fs.readFileSync(path.join(iconsDir, f)).toString('base64');
                        appIconsCache[key] = b64;
                    }
                }
            }
        }
    } catch (_) {}
    // Ensure aliases
    if (appIconsCache['antigravity'] && !appIconsCache['agy']) {
        appIconsCache['agy'] = appIconsCache['antigravity'];
    }
    if (appIconsCache['vscode'] && !appIconsCache['code']) {
        appIconsCache['code'] = appIconsCache['vscode'];
    }
    return appIconsCache;
}

function formatProcessTitle(processName, windowTitle) {
    const base = processName.toLowerCase().replace(/\.exe$/i, '');
    const friendlyMap = {
        'code': 'Visual Studio Code',
        'antigravity': 'Google Antigravity',
        'agy': 'Antigravity CLI',
        'brave': 'Brave Browser',
        'chrome': 'Google Chrome',
        'firefox': 'Mozilla Firefox',
        'msedge': 'Microsoft Edge',
        'explorer': 'File Explorer',
        'spotify': 'Spotify Music',
        'steam': 'Steam Client',
        'steamwebhelper': 'Steam',
        'discord': 'Discord',
        'node': 'Node.js Controller',
        'msmpeng': 'Windows Security',
        'wt': 'Windows Terminal',
        'cmd': 'Command Prompt',
        'powershell': 'Windows PowerShell',
        'pwsh': 'PowerShell 7',
        'taskmgr': 'Task Manager',
        'studio64': 'Android Studio',
        'notepad++': 'Notepad++',
        'notepad': 'Notepad',
        'vlc': 'VLC Media Player'
    };

    if (friendlyMap[base]) {
        return friendlyMap[base];
    }

    if (windowTitle && windowTitle.trim().length > 0 && !windowTitle.includes('---')) {
        const parts = windowTitle.split(' - ');
        if (parts.length > 1) {
            return parts[parts.length - 1].trim();
        }
        return windowTitle.trim().substring(0, 26);
    }

    return processName;
}

const USER_APP_SET = new Set([
    'brave', 'chrome', 'msedge', 'firefox', 'opera',
    'code', 'antigravity', 'agy', 'studio64', 'devenv', 'notepad++', 'sublime_text',
    'explorer', 'cmd', 'wt', 'powershell', 'pwsh', 'windowsterminal',
    'spotify', 'steam', 'steamwebhelper', 'discord', 'telegram', 'slack',
    'notepad', 'taskmgr', 'vlc', 'neatdm', 'winrar', '7zfm'
]);

let prevProcCpuCache = new Map();

function calcInstantCpu(pid, cpuSec) {
    if (typeof cpuSec !== 'number') return 0.0;
    const now = Date.now();
    let percent = 0.0;
    if (prevProcCpuCache.has(pid)) {
        const prev = prevProcCpuCache.get(pid);
        const deltaCpu = cpuSec - prev.cpuSec;
        const deltaSec = (now - prev.time) / 1000;
        if (deltaSec > 0.2 && deltaCpu >= 0) {
            const numCores = os.cpus().length || 1;
            percent = Math.min(99.9, Math.max(0, Math.round(((deltaCpu / deltaSec) / numCores) * 100 * 10) / 10));
        }
    }
    prevProcCpuCache.set(pid, { cpuSec, time: now });
    return percent;
}

function aggregateProcessList(rawProcesses, icons) {
    const groups = new Map();

    for (const p of rawProcesses) {
        const procName = p.ProcessName || p.name || '';
        const base = procName.toLowerCase().replace(/\.exe$/i, '');
        const hasWindow = p.MainWindowTitle && p.MainWindowTitle.trim().length > 0;
        const memMb = Math.round(((p.WorkingSet64 || p.memBytes || (p.memMb * 1048576) || 0) / 1048576) * 10) / 10;
        const rawCpuSec = typeof p.CPU === 'number' ? p.CPU : null;
        const cpuPercent = calcInstantCpu(p.Id || p.pid, rawCpuSec);

        if (!groups.has(base)) {
            const isUserApp = hasWindow || USER_APP_SET.has(base);
            const icon = icons[base] || (base === 'code' ? icons['vscode'] : '') || (base === 'agy' ? icons['antigravity'] : '') || '';
            groups.set(base, {
                base,
                exe: procName + '.exe',
                primaryPid: p.Id || p.pid,
                title: formatProcessTitle(procName, p.MainWindowTitle),
                hasWindow,
                count: 1,
                totalMem: memMb,
                totalCpu: cpuPercent,
                isUserApp,
                icon,
                highestMem: memMb
            });
        } else {
            const grp = groups.get(base);
            grp.count += 1;
            grp.totalMem = Math.round((grp.totalMem + memMb) * 10) / 10;
            grp.totalCpu = Math.round(Math.min(99.9, grp.totalCpu + cpuPercent) * 10) / 10;
            if (hasWindow) {
                grp.hasWindow = true;
                grp.isUserApp = true;
                grp.title = formatProcessTitle(procName, p.MainWindowTitle);
                grp.primaryPid = p.Id || p.pid;
            } else if (memMb > grp.highestMem && !grp.hasWindow) {
                grp.primaryPid = p.Id || p.pid;
                grp.highestMem = memMb;
            }
        }
    }

    const aggregated = [];
    for (const [base, grp] of groups.entries()) {
        const displayName = grp.count > 1 ? `${grp.title} (${grp.count})` : grp.title;
        aggregated.push({
            pid: grp.primaryPid,
            name: displayName,
            exe: grp.exe,
            cpu: grp.totalCpu,
            mem: grp.totalMem,
            type: grp.isUserApp ? 'app' : 'system',
            icon: grp.icon,
            count: grp.count
        });
    }

    // Sort: All 'app' on top, sorted by RAM descending; then 'system' sorted by RAM descending
    aggregated.sort((a, b) => {
        if (a.type === 'app' && b.type !== 'app') return -1;
        if (a.type !== 'app' && b.type === 'app') return 1;
        return b.mem - a.mem;
    });

    return aggregated.slice(0, 100);
}

function fallbackTasklist(callback) {
    const icons = loadAppIconsCache();
    child_process.exec('tasklist /FO CSV /NH', (tErr, tStdout) => {
        if (tErr || !tStdout) return callback([]);
        const lines = tStdout.trim().split('\n');
        const rawList = [];
        for (const line of lines) {
            const parts = line.split('","').map(s => s.replace(/"/g, '').trim());
            if (parts.length >= 5) {
                const exe = parts[0];
                const pid = parseInt(parts[1], 10);
                const memStr = parts[4].replace(/[^0-9]/g, '');
                const memBytes = (parseInt(memStr, 10) || 0) * 1024;
                const procName = exe.replace(/\.exe$/i, '');
                if (pid > 4) {
                    rawList.push({
                        Id: pid,
                        ProcessName: procName,
                        MainWindowTitle: '',
                        WorkingSet64: memBytes,
                        CPU: null
                    });
                }
            }
        }
        const list = aggregateProcessList(rawList, icons);
        callback(list);
    });
}

function getRunningProcessesSnapshot(callback) {
    fallbackTasklist(callback);
}

const PROTECTED_PROCESSES = ['system', 'csrss.exe', 'winlogon.exe', 'services.exe', 'lsass.exe', 'node.exe'];

function killProcessSafely(pid, exe, callback) {
    if (exe && PROTECTED_PROCESSES.includes(exe.toLowerCase())) {
        return callback({ success: false, pid, error: 'Cannot terminate protected system process.' });
    }
    const killCmd = (exe && !PROTECTED_PROCESSES.includes(exe.toLowerCase()))
        ? `taskkill /F /T /PID ${pid}`
        : `taskkill /F /PID ${pid}`;
    child_process.exec(killCmd, (err, stdout, stderr) => {
        if (err && exe) {
            child_process.exec(`taskkill /F /IM "${exe}"`, (imErr, imStdout, imStderr) => {
                if (imErr) {
                    return callback({ success: false, pid, error: imStderr || imErr.message });
                }
                callback({ success: true, pid, message: `Terminated ${exe}` });
            });
            return;
        }
        if (err) {
            return callback({ success: false, pid, error: stderr || err.message });
        }
        callback({ success: true, pid, message: `Terminated PID ${pid}` });
    });
}

// REST Process APIs
app.get('/api/pc/processes', requireDeviceAuth, (req, res) => {
    getRunningProcessesSnapshot((procs) => {
        res.json({ type: 'pc_processes_list', processes: procs });
    });
});

app.post('/api/pc/kill', requireDeviceAuth, (req, res) => {
    const pid = parseInt(req.body.pid, 10);
    killProcessSafely(pid, req.body.exe, (result) => {
        res.json(result);
    });
});

// Periodic 1-second pulse to connected phone remotes
setInterval(() => {
    if (activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) {
        const stats = getHardwareTelemetrySnapshot();
        broadcastToPhoneRemote({
            type: 'pc_hardware_stats',
            data: stats
        });
    }
}, 1000);

process.on('uncaughtException', (err) => {
    console.error('[PC] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('[PC] Unhandled Rejection:', reason);
});

function getNetworkIps() {
    return getAllNetworkInterfaces().lan;
}

function openUrlInDefaultBrowser(url) {
    try {
        if (process.platform === 'win32') {
            child_process.spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
        } else if (process.platform === 'darwin') {
            child_process.spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
        } else {
            child_process.spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
        }
    } catch (err) {
        console.warn('[Setup] Could not auto-open browser:', err.message);
    }
}

server.listen(PORT, () => {
    const cfInfo = resolveCloudflaredCommand();
    const nets = getAllNetworkInterfaces();
    console.log(`=======================================================`);
    console.log(`🚀 ${phoneConfig.controllerTitle || 'Integ®ate-RP'} PC Controller Active!`);
    console.log(`👤 Operator Profile:    ${phoneConfig.ownerName || '(First-Run Setup Pending)'}`);
    console.log(`🌐 Network Mode:        ${phoneConfig.networkMode || 'cloudflare_quick'}`);
    console.log(`🔑 1-Time Pairing PIN:  ${phoneConfig.pairingPin}`);
    console.log(`🔒 Device Token:        ${phoneConfig.deviceToken.substring(0, 16)}...`);
    console.log(`👉 Web Dashboard:       http://localhost:${PORT}`);
    if (nets.tailscale.length > 0) {
        console.log(`🟣 Tailscale IP(s):     ${nets.tailscale.map(n => n.ip).join(', ')}`);
    }
    if (nets.lan.length > 0) {
        console.log(`📶 Local LAN IP(s):     ${nets.lan.map(n => n.ip).join(', ')}`);
    }
    console.log(`=======================================================`);

    initSignaling();
    applyNetworkModeEngine();
    startUdpBeacon();
    startAdbReverseEngine();
    startTunnelHealthWatchdog();

    if (!phoneConfig.setupCompleted && process.env.NO_BROWSER !== '1') {
        console.log(`[Setup Wizard] First-run setup required — opening http://localhost:${PORT} in browser...`);
        openUrlInDefaultBrowser(`http://localhost:${PORT}`);
    } else if ((phoneConfig.networkMode === 'cloudflare_quick' || phoneConfig.networkMode === 'cloudflare_named') && !cfInfo.found) {
        console.log('[Cloudflare] cloudflared binary not found yet — download or switch network mode inside http://localhost:' + PORT);
    }
});

let adbReverseTimer = null;
function startAdbReverseEngine() {
    function runAdbReverse() {
        child_process.exec('adb reverse tcp:2018 tcp:2018', (err, stdout) => {
            if (!err && stdout && stdout.includes('2018')) {
                // USB port reversal is active
            }
        });
    }
    runAdbReverse();
    if (!adbReverseTimer) {
        adbReverseTimer = setInterval(runAdbReverse, 15000);
    }
}

let tunnelHealthWatchdogTimer = null;
let isRestartingTunnel = false;
let watchdogFailures = 0;
let tunnelStartTime = 0;

function restartCloudflareTunnel() {
    if (isRestartingTunnel) return;
    if (connectionState === 'CONNECTED' || (activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN)) {
        console.log('[Cloudflare Tunnel] Phone is actively connected; skipping tunnel restart.');
        watchdogFailures = 0;
        return;
    }
    isRestartingTunnel = true;
    watchdogFailures = 0;
    console.log('[Cloudflare Tunnel] 🔄 Restarting Cloudflare Quick Tunnel to recover connection...');
    activeTunnelUrl = null;
    if (cloudflaredProc) {
        try { cloudflaredProc.kill(); } catch (_) {}
        cloudflaredProc = null;
    }
    setTimeout(() => {
        isRestartingTunnel = false;
        initCloudflareTunnel();
    }, 2000);
}

function startTunnelHealthWatchdog() {
    if (tunnelHealthWatchdogTimer) return;
    tunnelHealthWatchdogTimer = setInterval(() => {
        const mode = phoneConfig.networkMode || 'cloudflare_quick';
        if (mode !== 'cloudflare_quick' && mode !== 'cloudflare_named') {
            watchdogFailures = 0;
            return;
        }
        if (!activeTunnelUrl || connectionState === 'CONNECTED' || (activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) || isRestartingTunnel) {
            watchdogFailures = 0;
            return;
        }
        // Allow at least 30s for initial Cloudflare DNS propagation
        if (Date.now() - tunnelStartTime < 30000) {
            return;
        }
        try {
            const parsed = new URL(activeTunnelUrl);
            const req = https.request({
                hostname: parsed.hostname,
                port: 443,
                path: '/api/pc/tunnel',
                method: 'GET',
                family: 4,
                timeout: 15000
            }, (res) => {
                if (res.statusCode >= 500) {
                    watchdogFailures++;
                    console.warn(`[Cloudflare Tunnel] ⚠️ Liveness probe returned HTTP ${res.statusCode} (${watchdogFailures}/3).`);
                    if (watchdogFailures >= 3 && connectionState !== 'CONNECTED' && !activePhoneWs) {
                        restartCloudflareTunnel();
                    }
                } else {
                    watchdogFailures = 0;
                }
            });
            req.on('timeout', () => {
                try { req.destroy(); } catch (_) {}
                if (connectionState === 'CONNECTED' || (activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) || isRestartingTunnel) return;
                watchdogFailures++;
                console.warn(`[Cloudflare Tunnel] ⚠️ Liveness probe timed out (${watchdogFailures}/3).`);
                if (watchdogFailures >= 3 && connectionState !== 'CONNECTED' && !activePhoneWs) {
                    restartCloudflareTunnel();
                }
            });
            req.on('error', (err) => {
                if (connectionState === 'CONNECTED' || (activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) || isRestartingTunnel) return;
                watchdogFailures++;
                console.warn(`[Cloudflare Tunnel] ⚠️ Liveness probe notice (${err.message}) (${watchdogFailures}/3).`);
                if (watchdogFailures >= 3 && connectionState !== 'CONNECTED' && !activePhoneWs) {
                    restartCloudflareTunnel();
                }
            });
            req.end();
        } catch (e) {
            console.warn('[Cloudflare Tunnel] Watchdog parse error:', e.message);
        }
    }, 30000);
}

function stopCloudflareTunnel() {
    if (cloudflaredProc) {
        const proc = cloudflaredProc;
        cloudflaredProc = null;
        try { proc.removeAllListeners('exit'); } catch (_) {}
        try { proc.kill(); } catch (_) {}
    }
    activeTunnelUrl = null;
}

function applyNetworkModeEngine() {
    const mode = phoneConfig.networkMode || 'cloudflare_quick';
    if (mode === 'cloudflare_quick' || mode === 'cloudflare_named') {
        stopCloudflareTunnel();
        initCloudflareTunnel();
    } else {
        stopCloudflareTunnel();
        console.log(`[Network Engine] Active mode: ${mode} (Connect URL: ${getEffectiveConnectUrl() || 'local/auto'})`);
        broadcastToBrowsers({ type: 'setup_updated', setupState: buildSetupStateSnapshot(true) });
    }
}

function downloadFileWithRedirects(urlStr, destPath, redirectsLeft = 6) {
    return new Promise((resolve, reject) => {
        https.get(urlStr, { headers: { 'User-Agent': 'Integrate-RP-Setup' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
                res.resume();
                return downloadFileWithRedirects(res.headers.location, destPath, redirectsLeft - 1).then(resolve, reject);
            }
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
            }
            const file = fs.createWriteStream(destPath);
            res.pipe(file);
            file.on('finish', () => file.close(() => resolve(destPath)));
            file.on('error', (err) => {
                try { fs.unlinkSync(destPath); } catch (_) {}
                reject(err);
            });
        }).on('error', reject);
    });
}

async function downloadCloudflaredBinary() {
    if (cloudflaredDownloadInProgress) {
        throw new Error('Download already in progress');
    }
    const existing = resolveCloudflaredCommand();
    if (existing.found) {
        return { alreadyInstalled: true, path: existing.command };
    }
    const assetMap = {
        'win32-x64': 'cloudflared-windows-amd64.exe',
        'win32-ia32': 'cloudflared-windows-386.exe',
        'linux-x64': 'cloudflared-linux-amd64',
        'linux-arm64': 'cloudflared-linux-arm64',
        'linux-arm': 'cloudflared-linux-arm',
        'darwin-arm64': 'cloudflared-darwin-arm64.tgz',
        'darwin-x64': 'cloudflared-darwin-amd64.tgz'
    };
    const key = `${process.platform}-${process.arch}`;
    const assetName = assetMap[key];
    if (!assetName) {
        throw new Error(`Unsupported platform/arch for auto-download: ${key}. Install cloudflared manually.`);
    }
    if (!fs.existsSync(toolsDir)) {
        fs.mkdirSync(toolsDir, { recursive: true });
    }
    cloudflaredDownloadInProgress = true;
    const downloadUrl = `https://github.com/cloudflare/cloudflared/releases/latest/download/${assetName}`;
    try {
        console.log(`[Cloudflare] Downloading ${assetName} from GitHub Releases...`);
        if (assetName.endsWith('.tgz')) {
            const tgzPath = path.join(toolsDir, assetName);
            await downloadFileWithRedirects(downloadUrl, tgzPath);
            child_process.execFileSync('tar', ['-xzf', tgzPath, '-C', toolsDir]);
            try { fs.unlinkSync(tgzPath); } catch (_) {}
        } else {
            await downloadFileWithRedirects(downloadUrl, localCloudflaredBinary);
        }
        if (process.platform !== 'win32' && fs.existsSync(localCloudflaredBinary)) {
            fs.chmodSync(localCloudflaredBinary, 0o755);
        }
        console.log(`[Cloudflare] ✅ Installed cloudflared to ${localCloudflaredBinary}`);
        return { downloaded: true, path: localCloudflaredBinary };
    } finally {
        cloudflaredDownloadInProgress = false;
    }
}

function initCloudflareTunnel() {
    const mode = phoneConfig.networkMode || 'cloudflare_quick';
    if (mode !== 'cloudflare_quick' && mode !== 'cloudflare_named') {
        return;
    }
    const cf = resolveCloudflaredCommand();
    if (!cf.found) {
        console.warn('[Cloudflare Tunnel] ⚠️ cloudflared binary not installed yet. Click "Download cloudflared" in Setup Wizard or install it in PATH.');
        return;
    }

    if (mode === 'cloudflare_named') {
        const token = (phoneConfig.cloudflareTunnelToken || '').trim();
        if (!token) {
            console.warn('[Cloudflare Tunnel] Named tunnel selected but no Cloudflare Tunnel Token configured yet.');
            return;
        }
        activeTunnelUrl = phoneConfig.customPublicUrl || '';
        console.log(`[Cloudflare Tunnel] 🚀 Launching Cloudflare Named Tunnel (${activeTunnelUrl || 'custom domain'})...`);
        try {
            cloudflaredProc = child_process.spawn(cf.command, ['tunnel', 'run', '--token', token], {
                stdio: ['ignore', 'pipe', 'pipe']
            });
            cloudflaredProc.stdout.on('data', () => {});
            cloudflaredProc.stderr.on('data', (d) => {
                const line = d.toString().trim();
                if (line && line.toLowerCase().includes('registered tunnel connection')) {
                    console.log('[Cloudflare Named Tunnel] ✅ Connection registered!');
                    tunnelStartTime = Date.now();
                    watchdogFailures = 0;
                    publishTunnelToBroker(true);
                    broadcastToBrowsers({ type: 'setup_updated', setupState: buildSetupStateSnapshot(true) });
                }
            });
            cloudflaredProc.on('exit', (code) => {
                console.log(`[Cloudflare Named Tunnel] Process exited (code ${code}).`);
                cloudflaredProc = null;
                if (!isShuttingDown && !isRestartingTunnel && phoneConfig.networkMode === 'cloudflare_named') {
                    setTimeout(initCloudflareTunnel, 4000);
                }
            });
        } catch (err) {
            console.error('[Cloudflare Named Tunnel] Failed to start:', err.message);
        }
        return;
    }

    console.log(`[Cloudflare Tunnel] 🚀 Launching Cloudflare Quick Tunnel for port ${PORT}...`);
    try {
        cloudflaredProc = child_process.spawn(cf.command, ['tunnel', '--url', `http://localhost:${PORT}`], {
            stdio: ['ignore', 'pipe', 'pipe']
        });

        const parseTunnelOutput = (data) => {
            const str = data.toString();
            const match = str.match(/https:\/\/(?!api\.)[a-zA-Z0-9-]+\.trycloudflare\.com/i);
            if (match && !activeTunnelUrl) {
                activeTunnelUrl = match[0];
                tunnelStartTime = Date.now();
                watchdogFailures = 0;
                console.log(`=======================================================`);
                console.log(`🌐 CLOUDFLARE WAN TUNNEL READY!`);
                console.log(`🔗 Public URL: ${activeTunnelUrl}`);
                console.log(`📱 Connect using URL or PIN: ${phoneConfig.pairingPin}`);
                console.log(`=======================================================`);

                try {
                    fs.writeFileSync(path.join(__dirname, 'tunnel_url.txt'), activeTunnelUrl, 'utf8');
                } catch (_) {}

                publishTunnelToBroker(true);
                broadcastToBrowsers({ type: 'setup_updated', setupState: buildSetupStateSnapshot(true) });
            }
        };

        cloudflaredProc.stdout.on('data', parseTunnelOutput);
        cloudflaredProc.stderr.on('data', parseTunnelOutput);

        cloudflaredProc.on('exit', (code) => {
            console.log(`[Cloudflare Tunnel] Process exited (code ${code}).`);
            cloudflaredProc = null;
            activeTunnelUrl = null;
            if (!isShuttingDown && !isRestartingTunnel && phoneConfig.networkMode === 'cloudflare_quick') {
                console.log(`[Cloudflare Tunnel] Auto-restarting in 3s...`);
                setTimeout(initCloudflareTunnel, 3000);
            }
        });
    } catch (err) {
        console.error('[Cloudflare Tunnel] Failed to start cloudflared:', err.message);
    }
}

function gracefulShutdown() {
    isShuttingDown = true;
    console.log('[PC] Gracefully shutting down Integ®ate-RP Server...');
    stopUdpBeacon();
    try {
        publishToFirebase({ type: "session_closed", pairingPin: phoneConfig.pairingPin, updatedAt: Date.now() });
    } catch (_) {}
    if (h264StreamPid) {
        try { child_process.execSync(`taskkill /F /PID ${h264StreamPid}`); } catch (_) {}
        h264StreamPid = null;
    }
    if (h264StreamServer) {
        try { h264StreamServer.close(); } catch (_) {}
    }
    if (tunnelHealthWatchdogTimer) {
        clearInterval(tunnelHealthWatchdogTimer);
        tunnelHealthWatchdogTimer = null;
    }
    try {
        broadcastToPhoneRemote({ type: 'session_close', reason: 'server_shutdown' });
    } catch (_) {}
    if (activePhoneWs) {
        try { activePhoneWs.close(); } catch (_) {}
        activePhoneWs = null;
    }
    if (cloudflaredProc) {
        try { cloudflaredProc.kill(); } catch (_) {}
        cloudflaredProc = null;
    }
    
    process.exit(0);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

process.on('exit', () => {
    if (cloudflaredProc) {
        try { cloudflaredProc.kill(); } catch (_) {}
    }
    
});
