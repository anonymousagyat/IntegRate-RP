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
app.use(express.json({ limit: '4mb' }));

// =====================================================
// New-Device Browser Access Gate (Trusted Browser Persistence)
// =====================================================
const TRUSTED_BROWSERS_PATH = path.join(__dirname, 'trusted_browsers.json');
const TRUST_COOKIE_NAME = 'rp_trust';
const DEFAULT_DASHBOARD_PASSWORD = process.env.RP_DASHBOARD_PASSWORD || '';
const AUTH_GATE_HTML_PATH = path.join(__dirname, 'public', 'auth-gate.html');
const authFailuresByIp = new Map();

let trustedBrowsersState = {
    signingKey: '',
    tokens: {}
};

function loadTrustedBrowsers() {
    let dirty = false;
    try {
        if (fs.existsSync(TRUSTED_BROWSERS_PATH)) {
            const raw = fs.readFileSync(TRUSTED_BROWSERS_PATH, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                if (typeof parsed.signingKey === 'string' && parsed.signingKey.length >= 32) {
                    trustedBrowsersState.signingKey = parsed.signingKey;
                }
                if (parsed.tokens && typeof parsed.tokens === 'object') {
                    trustedBrowsersState.tokens = parsed.tokens;
                }
            }
        }
    } catch (_) {}
    if (!trustedBrowsersState.signingKey) {
        trustedBrowsersState.signingKey = crypto.randomBytes(32).toString('hex');
        dirty = true;
    }
    if (dirty || !fs.existsSync(TRUSTED_BROWSERS_PATH)) {
        saveTrustedBrowsers();
    }
}

function saveTrustedBrowsers() {
    try {
        fs.writeFileSync(TRUSTED_BROWSERS_PATH, JSON.stringify(trustedBrowsersState, null, 2), 'utf8');
    } catch (_) {}
}

loadTrustedBrowsers();

function getActiveDashboardPassword() {
    return (phoneConfig && typeof phoneConfig.dashboardPassword === 'string' && phoneConfig.dashboardPassword)
        ? phoneConfig.dashboardPassword
        : DEFAULT_DASHBOARD_PASSWORD;
}

function verifyPasswordTimingSafe(candidate, expected) {
    const a = crypto.createHash('sha256').update(String(candidate || ''), 'utf8').digest();
    const b = crypto.createHash('sha256').update(String(expected || ''), 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
}

function signTrustToken(tokenId) {
    const sig = crypto.createHmac('sha256', trustedBrowsersState.signingKey).update(tokenId).digest('hex');
    return `${tokenId}.${sig}`;
}

function parseCookiesHeader(cookieHeader) {
    const out = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return out;
    const parts = cookieHeader.split(';');
    for (const part of parts) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        try {
            out[k] = decodeURIComponent(v);
        } catch (_) {
            out[k] = v;
        }
    }
    return out;
}

function getValidTrustRecord(req) {
    const cookies = parseCookiesHeader(req && req.headers && req.headers.cookie);
    const rawToken = cookies[TRUST_COOKIE_NAME];
    if (!rawToken || !rawToken.includes('.')) return null;
    const dotIdx = rawToken.indexOf('.');
    const tokenId = rawToken.slice(0, dotIdx);
    const sigHex = rawToken.slice(dotIdx + 1);
    if (!tokenId || !sigHex || !trustedBrowsersState.tokens[tokenId]) return null;
    const expectedHex = crypto.createHmac('sha256', trustedBrowsersState.signingKey).update(tokenId).digest('hex');
    const a = Buffer.from(sigHex, 'utf8');
    const b = Buffer.from(expectedHex, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return trustedBrowsersState.tokens[tokenId];
}

function isDashboardPasswordRequired() {
    return !!getActiveDashboardPassword();
}

function isBrowserTrusted(req) {
    if (!isDashboardPasswordRequired()) return true;
    return !!getValidTrustRecord(req);
}

function hasValidPhoneDeviceToken(req) {
    const token = (req && req.headers && req.headers['x-device-token'])
        || (req && req.query && req.query.token)
        || (req && req.body && req.body.token);
    return !!(token && phoneConfig && phoneConfig.deviceToken && String(token).trim() === String(phoneConfig.deviceToken).trim());
}

function serveAuthGateHtml(res) {
    res.setHeader('Cache-Control', 'no-store');
    if (fs.existsSync(AUTH_GATE_HTML_PATH)) {
        return res.status(200).sendFile(AUTH_GATE_HTML_PATH);
    }
    return res.status(401).send('Authentication required.');
}

function requireTrustedBrowser(req, res, next) {
    if (isBrowserTrusted(req) || hasValidPhoneDeviceToken(req)) {
        return next();
    }
    return res.status(401).json({ success: false, error: 'Authentication required' });
}

app.get('/api/auth/status', (req, res) => {
    const rec = getValidTrustRecord(req);
    const required = isDashboardPasswordRequired();
    res.json({ trusted: !required || !!rec, required, id: rec ? rec.id : null });
});

function issueTrustedBrowserCookie(req, res) {
    const now = Date.now();
    const tokenId = crypto.randomBytes(24).toString('hex');
    const ua = String((req.headers && req.headers['user-agent']) || 'Browser').slice(0, 120);
    trustedBrowsersState.tokens[tokenId] = {
        id: tokenId,
        label: ua,
        createdAt: now,
        lastSeenAt: now
    };
    saveTrustedBrowsers();

    const signedVal = encodeURIComponent(signTrustToken(tokenId));
    const isHttps = !!(req.secure || (req.headers && req.headers['x-forwarded-proto'] === 'https'));
    const cookieParts = [
        `${TRUST_COOKIE_NAME}=${signedVal}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        'Max-Age=315360000'
    ];
    if (isHttps) cookieParts.push('Secure');
    res.setHeader('Set-Cookie', cookieParts.join('; '));
}

app.post('/api/auth/unlock', (req, res) => {
    const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
    const failInfo = authFailuresByIp.get(ip);
    const now = Date.now();
    if (failInfo && failInfo.blockedUntil > now) {
        const waitSec = Math.max(1, Math.ceil((failInfo.blockedUntil - now) / 1000));
        return res.status(429).json({ success: false, error: `Too many attempts · Wait ${waitSec}s` });
    }

    const candidate = req.body && typeof req.body.password === 'string' ? req.body.password : '';
    if (!verifyPasswordTimingSafe(candidate, getActiveDashboardPassword())) {
        const nextCount = (failInfo ? failInfo.count : 0) + 1;
        const blockedUntil = nextCount >= 5 ? (now + 30000) : 0;
        authFailuresByIp.set(ip, { count: nextCount >= 5 ? 0 : nextCount, blockedUntil });
        return res.status(401).json({ success: false, error: 'Incorrect password' });
    }

    authFailuresByIp.delete(ip);
    issueTrustedBrowserCookie(req, res);
    return res.json({ success: true });
});

app.post('/api/auth/logout', (req, res) => {
    const rec = getValidTrustRecord(req);
    if (rec && rec.id && trustedBrowsersState.tokens[rec.id]) {
        delete trustedBrowsersState.tokens[rec.id];
        saveTrustedBrowsers();
    }
    res.setHeader('Set-Cookie', `${TRUST_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    res.json({ success: true });
});

app.post('/api/auth/revoke-others', requireTrustedBrowser, (req, res) => {
    const current = getValidTrustRecord(req);
    const keepId = current ? current.id : null;
    const nextTokens = {};
    if (keepId && trustedBrowsersState.tokens[keepId]) {
        nextTokens[keepId] = trustedBrowsersState.tokens[keepId];
    }
    trustedBrowsersState.tokens = nextTokens;
    saveTrustedBrowsers();
    res.json({ success: true });
});

// Protect HTML entry pages and private client scripts for unrecognized browsers
app.get(['/', '/index.html', '/viewer.html', '/camera.html', '/explorer.html', '/portal.html', '/viewer.js', '/camera.js', '/explorer.js', '/setup-wizard.js'], (req, res, next) => {
    if (isBrowserTrusted(req)) {
        if (req.path === '/') {
            return res.sendFile(path.join(__dirname, 'public', 'index.html'));
        }
        return next();
    }
    if (req.path.endsWith('.js')) {
        return res.status(401).type('application/javascript').send('/* Unauthorized */');
    }
    return serveAuthGateHtml(res);
});

app.get('/icons/app_default.png', (req, res) => {
    const appIconPath = path.join(__dirname, '..', 'android-app', 'app', 'src', 'main', 'res', 'mipmap-xxxhdpi', 'ic_launcher.png');
    res.setHeader('Cache-Control', 'no-store');
    if (fs.existsSync(appIconPath)) {
        return res.sendFile(appIconPath);
    }
    return res.sendFile(path.join(__dirname, 'public', 'logo.png'));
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
const activeUploadTargets = new Map(); // uploadId -> deviceId (pins chunks to the upload's target phone)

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
                        knownDeviceRegistry.set(item.id, {
                            ...item,
                            rtt: null,
                            avgRtt: null
                        });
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

// Persistent Blocked Phone Numbers Registry (mirrors phone-resident CallScreeningService list)
const BLOCKED_NUMBERS_PATH = path.join(__dirname, 'blocked_numbers.json');
let blockedNumbers = new Map(); // canonical digitsKey -> entry
let phoneCallScreeningActive = false;

function normalizePhoneDigits(raw) {
    return String(raw || '').replace(/[^0-9]/g, '');
}

function phoneNumbersMatch(aRaw, bRaw) {
    const a = normalizePhoneDigits(aRaw);
    const b = normalizePhoneDigits(bRaw);
    if (!a || !b) return false;
    if (a === b) return true;
    return a.length >= 10 && b.length >= 10 && a.slice(-10) === b.slice(-10);
}

function findBlockedNumberEntry(rawNumber) {
    const targetDigits = normalizePhoneDigits(rawNumber);
    if (!targetDigits && !rawNumber) return null;
    for (const entry of blockedNumbers.values()) {
        if (phoneNumbersMatch(entry.digitsKey, targetDigits) || phoneNumbersMatch(entry.number, rawNumber)) {
            return entry;
        }
    }
    return null;
}

function loadBlockedNumbers() {
    try {
        if (fs.existsSync(BLOCKED_NUMBERS_PATH)) {
            const raw = fs.readFileSync(BLOCKED_NUMBERS_PATH, 'utf8');
            const list = JSON.parse(raw);
            if (Array.isArray(list)) {
                for (const item of list) {
                    const digits = normalizePhoneDigits(item && (item.digitsKey || item.number));
                    if (digits) {
                        const key = digits.length >= 10 ? digits.slice(-10) : digits;
                        blockedNumbers.set(key, {
                            id: item.id || `blk_${item.blockedAt || Date.now()}`,
                            number: item.number || digits,
                            digitsKey: digits,
                            label: item.label || '',
                            blockedAt: item.blockedAt || Date.now(),
                            blockedCallsCount: Number(item.blockedCallsCount) || 0,
                            lastBlockedAt: Number(item.lastBlockedAt) || 0
                        });
                    }
                }
                console.log(`[Dialer] Loaded ${blockedNumbers.size} blocked phone number rule(s).`);
            }
        }
    } catch (err) {
        console.warn('[Dialer] Could not load blocked_numbers.json:', err.message);
    }
}

function saveBlockedNumbers() {
    try {
        const list = Array.from(blockedNumbers.values());
        fs.writeFileSync(BLOCKED_NUMBERS_PATH, JSON.stringify(list, null, 2), 'utf8');
    } catch (err) {
        console.warn('[Dialer] Could not save blocked_numbers.json:', err.message);
    }
}

function getBlockedNumbersList() {
    return Array.from(blockedNumbers.values()).sort((a, b) => (b.blockedAt || 0) - (a.blockedAt || 0));
}

function blockPhoneNumberRule(rawNumber, label = '') {
    const trimmed = String(rawNumber || '').trim();
    const digits = normalizePhoneDigits(trimmed);
    if (!digits) return null;
    const key = digits.length >= 10 ? digits.slice(-10) : digits;
    const existing = blockedNumbers.get(key);
    const now = Date.now();
    const entry = {
        id: existing ? existing.id : `blk_${now}`,
        number: trimmed,
        digitsKey: digits,
        label: String(label || '').trim() || (existing ? existing.label : ''),
        blockedAt: existing ? existing.blockedAt : now,
        blockedCallsCount: existing ? (existing.blockedCallsCount || 0) : 0,
        lastBlockedAt: existing ? (existing.lastBlockedAt || 0) : 0
    };
    blockedNumbers.set(key, entry);
    saveBlockedNumbers();
    return entry;
}

function unblockPhoneNumberRule(rawNumberOrId) {
    const target = String(rawNumberOrId || '').trim();
    const digits = normalizePhoneDigits(target);
    let removed = null;
    for (const [key, entry] of blockedNumbers.entries()) {
        if (entry.id === target || phoneNumbersMatch(entry.digitsKey, digits) || phoneNumbersMatch(entry.number, target)) {
            removed = entry;
            blockedNumbers.delete(key);
        }
    }
    if (removed) saveBlockedNumbers();
    return removed;
}

function broadcastBlockedNumbers() {
    broadcastToBrowsers({
        type: 'blocked_numbers_update',
        blockedNumbers: getBlockedNumbersList(),
        callScreeningActive: phoneCallScreeningActive
    });
}

function syncBlockedNumbersToConnectedPhones() {
    const list = getBlockedNumbersList();
    if (list.length === 0) return;
    for (const dev of connectedPhones.values()) {
        if (dev && dev.ws && dev.ws.readyState === WebSocket.OPEN) {
            try {
                dev.ws.send(JSON.stringify({ action: 'sync_blocked_numbers', numbers: list }));
            } catch (_) {}
        }
    }
}

loadBlockedNumbers();

function normStr(v) {
    return (v === undefined || v === null) ? '' : String(v).trim();
}

function extractDeviceIdentity(msg, cleanIp) {
    const nested = (msg && typeof msg.identity === 'object' && msg.identity) ? msg.identity : {};
    const androidId = normStr(msg.androidId || nested.androidId);
    const installUuid = normStr(msg.installUuid || nested.installUuid);
    const packageName = normStr(msg.packageName || nested.packageName);
    const hasTrackingMedia = !!(msg.hasTrackingMedia || nested.hasTrackingMedia || packageName === 'com.projectt.app');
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
        packageName,
        hasTrackingMedia,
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
    deviceContacts.delete(deviceId);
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
            lastPhoneRttMs = getDeviceRtt(nextWs) ?? -1;
            broadcastToBrowsers({
                type: 'status_change',
                state: 'CONNECTED',
                rtt: getDeviceRtt(nextWs),
                avgRtt: getDeviceAvgRtt(nextWs),
                phoneConfig: { ...getSafePhoneConfig(), ip: nextWs.deviceIp, isTunnel: !nextWs.isLan }
            });
        } else {
            activePhoneWs = null;
            connectionState = 'DISCONNECTED';
            lastPhoneRttMs = -1;
            if (activeMkvWriter) stopServerRecording();
            if (activeWavWriter) stopServerMicRecording();
            if (activeCameraMkvWriter) stopServerCameraRecording();
            scheduleNextPoll();
            broadcastToBrowsers({
                type: 'status_change',
                state: connectionState,
                rtt: null,
                avgRtt: null,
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
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(s)) {
        return `http://${s}:${PORT}`;
    }
    if (!/^(https?|wss?):\/\//i.test(s)) {
        s = (/^(127\.|10\.|192\.168\.|100\.|localhost)/i.test(s) ? 'http://' : 'https://') + s;
    }
    return s;
}

function isLocalRequest(req) {
    const remoteIp = (req && req.socket && req.socket.remoteAddress) || '';
    return remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
}

// Persistent configuration state (Clean First-Run Open-Source Defaults)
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
            if (typeof parsed.dashboardPassword === 'string' && parsed.dashboardPassword) phoneConfig.dashboardPassword = parsed.dashboardPassword;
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
            firebaseDbHost: phoneConfig.firebaseDbHost || '',
            ...(phoneConfig.dashboardPassword ? { dashboardPassword: phoneConfig.dashboardPassword } : {})
        }, null, 2), 'utf8');
    } catch (_) {}
}

loadSavedConfig();

let connectionState = 'DISCONNECTED'; // DISCONNECTED, CONNECTING, CONNECTED
let phoneSocket = null;
let telemetryCache = null;
let lastTelemetryTime = null;
let currentMode = 'idle'; // Legacy default screen mode alias ('idle', 'skeleton', 'video', 'silent')
const STREAM_MAGIC_0 = 0x49; // 'I'
const STREAM_MAGIC_1 = 0x52; // 'R'
const STREAM_MAGIC_2 = 0x50; // 'P'
const STREAM_CH_SCREEN = 0x01;
const STREAM_CH_CAMERA = 0x02;
const phoneStreamStates = new Map(); // deviceId -> { screenMode, screenPaused, cameraActive, lastRequestedChannel }
let activeMkvWriterDeviceId = null;
let activeCameraMkvWriterDeviceId = null;

function getPhoneStreamState(deviceId) {
    const key = deviceId || '__default__';
    let st = phoneStreamStates.get(key);
    if (!st) {
        st = {
            screenMode: 'idle',
            screenPaused: true,
            cameraActive: false,
            lastRequestedChannel: 'screen',
            supportsSplitChannels: false
        };
        phoneStreamStates.set(key, st);
    }
    return st;
}

function getRoutingDefaultDeviceId() {
    return (activePhoneWs && activePhoneWs.deviceId) || preferredActiveDeviceId || getFallbackDeviceId() || null;
}

function dispatchPhoneStreamCommand(targetDeviceId, kind, params = {}) {
    const devId = targetDeviceId || getRoutingDefaultDeviceId();
    const st = getPhoneStreamState(devId);
    const devArg = targetDeviceId || undefined;
    const isV2 = !!st.supportsSplitChannels;

    if (isV2) {
        if (kind === 'set_screen_mode') {
            sendToPhone({ action: 'set_screen_mode', mode: params.mode, quality: streamQuality, deviceId: devArg });
        } else if (kind === 'start_screen' || kind === 'resume_screen') {
            sendToPhone({ action: kind, mode: params.mode, quality: streamQuality, deviceId: devArg });
        } else if (kind === 'pause_screen' || kind === 'stop_screen') {
            sendToPhone({ action: kind, channel: 'screen', deviceId: devArg });
        } else if (kind === 'start_camera') {
            sendToPhone({ action: 'start_camera', front: params.front, target: params.target, deviceId: devArg });
        } else if (kind === 'stop_camera') {
            sendToPhone({ action: 'stop_camera', channel: 'camera', deviceId: devArg });
        }
        return;
    }

    // Backward compatibility for existing installed v1 APKs (no split-channel handlers yet)
    if (kind === 'set_screen_mode') {
        sendToPhone({ type: 'set_mode', mode: params.mode, quality: streamQuality, deviceId: devArg });
    } else if (kind === 'start_screen' || kind === 'resume_screen') {
        sendToPhone({ type: 'set_mode', mode: params.mode, quality: streamQuality, deviceId: devArg });
        setTimeout(() => {
            sendToPhone({ action: 'resume_stream', deviceId: devArg });
        }, 40);
    } else if (kind === 'pause_screen' || kind === 'stop_screen') {
        if (!st.cameraActive && countBrowserSubscribers('camera', devId) === 0) {
            sendToPhone({ action: kind === 'stop_screen' ? 'stop_stream' : 'pause_stream', deviceId: devArg });
        }
    } else if (kind === 'start_camera') {
        sendToPhone({ type: 'set_mode', mode: 'camera', front: params.front, deviceId: devArg });
        setTimeout(() => {
            sendToPhone({ action: 'resume_stream', deviceId: devArg });
        }, 40);
    } else if (kind === 'stop_camera') {
        sendToPhone({ action: 'stop_stream', deviceId: devArg });
        if (!st.screenPaused && countBrowserSubscribers('screen', devId) > 0) {
            const restoreMode = st.screenMode && st.screenMode !== 'idle' ? st.screenMode : 'silent';
            st.lastRequestedChannel = 'screen';
            setTimeout(() => {
                sendToPhone({ type: 'set_mode', mode: restoreMode, quality: streamQuality, deviceId: devArg });
                setTimeout(() => {
                    sendToPhone({ action: 'resume_stream', deviceId: devArg });
                }, 40);
            }, 60);
        }
    }
}

function wrapTaggedStreamPacket(channel, rawJpegBuffer) {
    const payload = Buffer.isBuffer(rawJpegBuffer) ? rawJpegBuffer : Buffer.from(rawJpegBuffer);
    const out = Buffer.allocUnsafe(4 + payload.length);
    out[0] = STREAM_MAGIC_0;
    out[1] = STREAM_MAGIC_1;
    out[2] = STREAM_MAGIC_2;
    out[3] = channel === 'camera' ? STREAM_CH_CAMERA : STREAM_CH_SCREEN;
    payload.copy(out, 4);
    return out;
}

function parseIncomingPhoneBinary(rawData, sourceDevId) {
    const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
    if (buf.length >= 4 && buf[0] === STREAM_MAGIC_0 && buf[1] === STREAM_MAGIC_1 && buf[2] === STREAM_MAGIC_2) {
        if (sourceDevId) {
            getPhoneStreamState(sourceDevId).supportsSplitChannels = true;
        }
        const ch = buf[3] === STREAM_CH_CAMERA ? 'camera' : 'screen';
        return {
            channel: ch,
            jpegPayload: buf.subarray(4),
            taggedPacket: buf
        };
    }

    // Legacy untagged APK fallback (raw JPEG starts with 0xFF 0xD8): route by phone state
    const st = getPhoneStreamState(sourceDevId);
    let channel = st.lastRequestedChannel || 'screen';
    if (st.cameraActive && (st.screenPaused || st.screenMode === 'idle' || st.screenMode === 'skeleton')) {
        channel = 'camera';
    } else if (!st.cameraActive && !st.screenPaused && (st.screenMode === 'silent' || st.screenMode === 'video')) {
        channel = 'screen';
    }
    return {
        channel,
        jpegPayload: buf,
        taggedPacket: wrapTaggedStreamPacket(channel, buf)
    };
}

function broadcastBinaryToChannel(channel, sourceDevId, taggedPacket) {
    const defaultDevId = getRoutingDefaultDeviceId();
    wssBrowser.clients.forEach((client) => {
        if (client.readyState !== WebSocket.OPEN || client.bufferedAmount !== 0) return;
        if (client.streamChannel !== channel) return;
        const clientTargetDevId = client.subscribedDeviceId || defaultDevId;
        if (sourceDevId && clientTargetDevId && clientTargetDevId !== sourceDevId) return;
        client.send(taggedPacket, { binary: true });
    });
}

function handleIncomingPhoneBinary(sourceDevId, rawData) {
    const { channel, jpegPayload, taggedPacket } = parseIncomingPhoneBinary(rawData, sourceDevId);
    if (channel === 'screen') {
        if (activeMkvWriter && (!activeMkvWriterDeviceId || !sourceDevId || activeMkvWriterDeviceId === sourceDevId)) {
            try {
                activeMkvWriter.addFrame(jpegPayload);
            } catch (recErr) {
                console.error('[Recording] Frame append error:', recErr.message);
            }
        }
    } else if (channel === 'camera') {
        if (activeCameraMkvWriter && (!activeCameraMkvWriterDeviceId || !sourceDevId || activeCameraMkvWriterDeviceId === sourceDevId)) {
            try {
                activeCameraMkvWriter.addFrame(jpegPayload);
            } catch (camErr) {
                console.error('[Camera Recording] Frame append error:', camErr.message);
            }
        }
    }
    broadcastBinaryToChannel(channel, sourceDevId, taggedPacket);
}

const channelIdleStopTimers = new Map();

function countBrowserSubscribers(channel, targetDeviceId) {
    const defaultDevId = getRoutingDefaultDeviceId();
    let count = 0;
    wssBrowser.clients.forEach((client) => {
        if (client.readyState !== WebSocket.OPEN) return;
        if (client.streamChannel !== channel) return;
        const clientDevId = client.subscribedDeviceId || defaultDevId;
        if (!targetDeviceId || !clientDevId || clientDevId === targetDeviceId) {
            count++;
        }
    });
    return count;
}

function scheduleChannelIdleCheck(channel, targetDeviceId, delayMs = 2500) {
    if (!channel || channel === 'none') return;
    const devKey = targetDeviceId || getRoutingDefaultDeviceId() || '__default__';
    const timerKey = `${channel}:${devKey}`;
    if (channelIdleStopTimers.has(timerKey)) {
        clearTimeout(channelIdleStopTimers.get(timerKey));
    }
    const timer = setTimeout(() => {
        channelIdleStopTimers.delete(timerKey);
        const remaining = countBrowserSubscribers(channel, targetDeviceId || getRoutingDefaultDeviceId());
        if (remaining > 0) return;
        const effectiveDevId = targetDeviceId || getRoutingDefaultDeviceId();
        if (channel === 'screen') {
            if (activeMkvWriter && (!activeMkvWriterDeviceId || !effectiveDevId || activeMkvWriterDeviceId === effectiveDevId)) {
                return;
            }
            const st = getPhoneStreamState(effectiveDevId);
            st.screenPaused = true;
            console.log(`[PC] No remaining screen viewers for ${effectiveDevId || 'active phone'}. Stopping screen capture.`);
            dispatchPhoneStreamCommand(effectiveDevId, 'stop_screen');
        } else if (channel === 'camera') {
            if (activeCameraMkvWriter && (!activeCameraMkvWriterDeviceId || !effectiveDevId || activeCameraMkvWriterDeviceId === effectiveDevId)) {
                return;
            }
            const st = getPhoneStreamState(effectiveDevId);
            st.cameraActive = false;
            console.log(`[PC] No remaining camera viewers for ${effectiveDevId || 'active phone'}. Stopping camera sensor.`);
            dispatchPhoneStreamCommand(effectiveDevId, 'stop_camera');
        }
    }, delayMs);
    channelIdleStopTimers.set(timerKey, timer);
}
let streamQuality = { fps: 30, bitrateKbps: 2000, idleThrottling: true };
let currentSkeletonTree = null;
let lastSkeletonErrorMsg = '';
let lastSkeletonErrorLogTime = 0;
let smsHistoryCache = [];
let contactsCache = [];
const deviceContacts = new Map(); // deviceId -> Array<{ name, number }>
const pendingContactSyncBuffers = new Map(); // syncKey -> { deviceId, chunks, totalChunks, totalCount, createdAt }

function getDeviceContacts(deviceId) {
    if (!deviceId) return [];
    return deviceContacts.get(deviceId) || [];
}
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
        if (lower.includes('vethernet') || lower.includes('wsl') || lower.includes('hyper-v') || lower.includes('vmware') || lower.includes('virtualbox') || lower.includes('host-only')) {
            continue;
        }
        for (const iface of interfaces[name]) {
            if (iface.family !== 'IPv4' || iface.internal || iface.address.startsWith('169.254.')) continue;
            // Skip VirtualBox default Host-Only subnet (unreachable from phones on Wi-Fi)
            if (iface.address.startsWith('192.168.56.')) continue;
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
    // Prefer Wi-Fi / WLAN adapters first so nets.lan[0] is the phone-reachable router IP
    lan.sort((a, b) => {
        const aWifi = /wi-?fi|wlan|wireless/i.test(a.name) ? 0 : 1;
        const bWifi = /wi-?fi|wlan|wireless/i.test(b.name) ? 0 : 1;
        return aWifi - bWifi;
    });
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
        pcName: os.hostname(),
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
        hasDashboardPassword: isDashboardPasswordRequired(),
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
let fleetRttMonitorTimer = null;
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
    if (phoneConfig.networkMode === 'lan' || phoneConfig.networkMode === 'usb_adb') return;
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
        pcName: os.hostname(),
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
let activeProbeTargetId = null;
const MAX_PROBES = 12;
let lastPhoneRttMs = -1;
let udpBeaconSocket = null;
const RTT_SAMPLE_WINDOW = 5;

function isValidRttMs(val) {
    return typeof val === 'number' && Number.isFinite(val) && val > 0;
}

function getTargetDeviceId(wsOrId) {
    if (!wsOrId) return activePhoneWs ? activePhoneWs.deviceId : null;
    if (typeof wsOrId === 'string') return wsOrId;
    return wsOrId.deviceId || null;
}

function getDeviceRtt(wsOrId) {
    const devId = getTargetDeviceId(wsOrId);
    if (!devId) return null;
    const dev = connectedPhones.get(devId);
    if (dev && dev.ws && dev.ws.readyState === WebSocket.OPEN && isValidRttMs(dev.rtt)) {
        return dev.rtt;
    }
    return null;
}

function getDeviceAvgRtt(wsOrId) {
    const devId = getTargetDeviceId(wsOrId);
    if (!devId) return null;
    const dev = connectedPhones.get(devId);
    if (!dev || !dev.ws || dev.ws.readyState !== WebSocket.OPEN) return null;
    if (isValidRttMs(dev.avgRtt)) return dev.avgRtt;
    return isValidRttMs(dev.rtt) ? dev.rtt : null;
}

function getActivePhoneRtt() {
    const devId = preferredActiveDeviceId || (activePhoneWs ? activePhoneWs.deviceId : null);
    return getDeviceRtt(devId);
}

function getActivePhoneAvgRtt() {
    const devId = preferredActiveDeviceId || (activePhoneWs ? activePhoneWs.deviceId : null);
    return getDeviceAvgRtt(devId);
}

/** Allocate a unique numeric timestamp key for monotonic RTT timing on a socket. */
function allocateMonotonicPingTs(ws) {
    if (!ws._pendingPings) ws._pendingPings = new Map();
    const cutoffNs = process.hrtime.bigint() - 30000000000n;
    for (const [k, tNs] of ws._pendingPings.entries()) {
        if (tNs < cutoffNs) ws._pendingPings.delete(k);
    }
    while (ws._pendingPings.size >= 20) {
        const oldestKey = ws._pendingPings.keys().next().value;
        if (oldestKey === undefined) break;
        ws._pendingPings.delete(oldestKey);
    }
    let ts = Date.now();
    while (ws._pendingPings.has(ts)) ts++;
    ws._pendingPings.set(ts, process.hrtime.bigint());
    return ts;
}

/** Measure live PC-to-phone round-trip latency over an authenticated socket. */
function measureDeviceRtt(targetWs, { probe = 0, force = false, minIntervalMs = 1500 } = {}) {
    if (!targetWs || targetWs.readyState !== WebSocket.OPEN) return false;
    const now = Date.now();
    if (!force && probe <= 0 && targetWs._lastPingSentAt && (now - targetWs._lastPingSentAt) < minIntervalMs) {
        return false;
    }
    try {
        const ts = allocateMonotonicPingTs(targetWs);
        targetWs._lastPingSentAt = now;
        if (probe > 0) targetWs._manualProbePending = true;
        targetWs.send(JSON.stringify({ type: 'ping', timestamp: ts, probe }));
        return true;
    } catch (_) {
        return false;
    }
}

function measureAllConnectedDevicesRtt({ maxAgeMs = 5000, force = false } = {}) {
    const now = Date.now();
    let count = 0;
    for (const dev of connectedPhones.values()) {
        if (!dev || !dev.ws || dev.ws.readyState !== WebSocket.OPEN) continue;
        const ageMs = dev.lastRttAt ? (now - dev.lastRttAt) : Infinity;
        if (force || !isValidRttMs(dev.rtt) || ageMs >= maxAgeMs) {
            if (measureDeviceRtt(dev.ws, { force })) count++;
        }
    }
    return count;
}

/** Record an authentic measured RTT sample for the responding device only. */
function recordDeviceRttSample(ws, rttMs) {
    if (!isValidRttMs(rttMs)) return;
    const now = Date.now();
    const devId = ws && ws.deviceId;
    if (devId && connectedPhones.has(devId)) {
        const devEntry = connectedPhones.get(devId);
        devEntry.rtt = rttMs;
        devEntry.lastRttAt = now;
        if (!Array.isArray(devEntry.rttSamples)) devEntry.rttSamples = [];
        devEntry.rttSamples.push(rttMs);
        if (devEntry.rttSamples.length > RTT_SAMPLE_WINDOW) {
            devEntry.rttSamples.shift();
        }
        const sum = devEntry.rttSamples.reduce((acc, v) => acc + v, 0);
        devEntry.avgRtt = Math.round(sum / devEntry.rttSamples.length);
        if (knownDeviceRegistry.has(devId)) {
            const reg = knownDeviceRegistry.get(devId);
            reg.rtt = rttMs;
            reg.avgRtt = devEntry.avgRtt;
        }
    }
}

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

function resolveProbeTargetWs(targetDevId) {
    if (targetDevId && connectedPhones.has(targetDevId)) {
        const dev = connectedPhones.get(targetDevId);
        if (dev && dev.ws && dev.ws.readyState === WebSocket.OPEN) return dev.ws;
    } else if (targetDevId && activePhoneWs && activePhoneWs.deviceId === targetDevId && activePhoneWs.readyState === WebSocket.OPEN) {
        return activePhoneWs;
    } else if (!targetDevId && activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) {
        return activePhoneWs;
    }
    return null;
}

function triggerOnDemandProbe(targetDevId = null) {
    if (activeProbeTimer) {
        clearInterval(activeProbeTimer);
        activeProbeTimer = null;
    }
    activeProbeCount = 0;
    activeProbeTargetId = targetDevId || null;

    console.log(`[Integ®ate-RP] ⚡ Starting on-demand probe for ${targetDevId || 'fleet'} (Max ${MAX_PROBES} attempts)...`);
    broadcastToBrowsers({
        type: 'probe_status',
        state: 'PROBING',
        attempt: 1,
        maxAttempts: MAX_PROBES
    });

    const targetWs = resolveProbeTargetWs(targetDevId);
    if (targetWs) {
        measureDeviceRtt(targetWs, { probe: 1, force: true });
    } else {
        publishTunnelToBroker(true);
        dispatchLanUdpBeacon(targetDevId);
    }

    activeProbeTimer = setInterval(() => {
        activeProbeCount++;
        if (activeProbeCount >= MAX_PROBES) {
            clearInterval(activeProbeTimer);
            activeProbeTimer = null;
            activeProbeTargetId = null;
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

        const currentTargetWs = resolveProbeTargetWs(targetDevId);
        if (currentTargetWs) {
            measureDeviceRtt(currentTargetWs, { probe: activeProbeCount + 1, force: true });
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

let lanBeaconTimer = null;

function syncLanBeaconLoop() {
    if (phoneConfig.networkMode === 'lan') {
        initUdpSocket();
        dispatchLanUdpBeacon();
        if (!lanBeaconTimer) {
            lanBeaconTimer = setInterval(() => {
                if (phoneConfig.networkMode !== 'lan') {
                    clearInterval(lanBeaconTimer);
                    lanBeaconTimer = null;
                    return;
                }
                const hasOpenPhone = activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN;
                if (!hasOpenPhone) {
                    dispatchLanUdpBeacon();
                }
            }, 5000);
        }
    } else if (lanBeaconTimer) {
        clearInterval(lanBeaconTimer);
        lanBeaconTimer = null;
    }
}

function startUdpBeacon() {
    initUdpSocket();
    syncLanBeaconLoop();
}

function stopUdpBeacon() {
    if (activeProbeTimer) {
        clearInterval(activeProbeTimer);
        activeProbeTimer = null;
    }
    if (lanBeaconTimer) {
        clearInterval(lanBeaconTimer);
        lanBeaconTimer = null;
    }
    activeProbeTargetId = null;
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
        lastPhoneRttMs = -1;
        stopPcScreenStreaming(true);
        broadcastToBrowsers({
            type: 'status_change',
            state: connectionState,
            rtt: null,
            avgRtt: null,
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

    if (!fleetRttMonitorTimer) {
        fleetRttMonitorTimer = setInterval(() => {
            if (wssBrowser.clients.size > 0 && connectedPhones.size > 0) {
                measureAllConnectedDevicesRtt({ maxAgeMs: 8500 });
            }
        }, 10000);
    }

    if (phoneConfig.networkMode === 'lan' || phoneConfig.networkMode === 'usb_adb') {
        console.log(`[Integ®ate-RP] Standby PIN: ${phoneConfig.pairingPin} | Local ${phoneConfig.networkMode === 'lan' ? 'Wi-Fi UDP' : 'USB ADB'} mode active (relay disabled).`);
        return;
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
        pcName: os.hostname(),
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
function startServerRecording(targetDeviceId = null) {
    if (activeMkvWriter) {
        console.log('[Recording] Recording already active.');
        return;
    }
    const devId = targetDeviceId || getRoutingDefaultDeviceId();
    const width = phoneScreenWidth || 1080;
    const height = phoneScreenHeight || 2400;
    const now = new Date();
    const pad = (n) => n.toString().padStart(2, '0');
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const filename = `Integrate-RP_Screen_Record_${dateStr}.mkv`;
    const filePath = path.join(recordingsDir, filename);

    try {
        activeMkvWriter = new MkvWriter(filePath, width, height);
        activeMkvWriterDeviceId = devId || null;
        recordingStartTime = Date.now();
        const st = getPhoneStreamState(devId);
        const recMode = (st.screenMode && st.screenMode !== 'idle') ? st.screenMode : (currentMode && currentMode !== 'idle' ? currentMode : 'silent');
        if (devId && (st.screenMode === 'idle' || st.screenPaused)) {
            st.screenMode = recMode;
            st.screenPaused = false;
            st.lastRequestedChannel = 'screen';
            dispatchPhoneStreamCommand(devId, 'start_screen', { mode: recMode });
        }
        console.log(`[Recording] 🔴 Started PC-side Direct MKV screen recording to: ${filePath} (${width}x${height}, device: ${devId || 'default'}, mode: ${st.screenMode || currentMode})`);

        broadcastToBrowsers({
            type: 'recording_status',
            isRecording: true,
            mode: st.screenMode || currentMode,
            deviceId: activeMkvWriterDeviceId,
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
                deviceId: activeMkvWriterDeviceId,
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
    activeMkvWriterDeviceId = null;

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
function startServerCameraRecording(reqWidth, reqHeight, targetDeviceId = null) {
    if (activeCameraMkvWriter) {
        console.log('[Camera Recording] Recording already active.');
        return;
    }
    const devId = targetDeviceId || getRoutingDefaultDeviceId();
    const width = parseInt(reqWidth, 10) || lastKnownCameraWidth || 1280;
    const height = parseInt(reqHeight, 10) || lastKnownCameraHeight || 720;
    const now = new Date();
    const pad = (n) => n.toString().padStart(2, '0');
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const filename = `Integrate-RP_Camera_Record_${dateStr}.mkv`;
    const filePath = path.join(recordingsDir, filename);

    try {
        activeCameraMkvWriter = new MkvWriter(filePath, width, height);
        activeCameraMkvWriterDeviceId = devId || null;
        cameraRecordingStartTime = Date.now();
        console.log(`[Camera Recording] 🔴 Started PC-side Direct MKV camera recording to: ${filePath} (${width}x${height})`);

        // Automatically ensure camera stream is active without altering screen streaming state
        const st = getPhoneStreamState(devId);
        if (!st.cameraActive) {
            st.cameraActive = true;
            st.lastRequestedChannel = 'camera';
            dispatchPhoneStreamCommand(devId, 'start_camera');
        }

        broadcastToBrowsers({
            type: 'camera_recording_status',
            isRecording: true,
            deviceId: activeCameraMkvWriterDeviceId,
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
    activeCameraMkvWriterDeviceId = null;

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

function openLocalTargetInOs(targetPath, selectFile = false) {
    const resolved = path.resolve(targetPath);
    if (process.platform === 'win32') {
        const sanitized = resolved.replace(/"/g, '');
        if (selectFile) {
            child_process.exec(`explorer.exe /select,"${sanitized}"`);
        } else {
            child_process.exec(`explorer.exe "${sanitized}"`);
        }
    } else if (process.platform === 'darwin') {
        const args = selectFile ? ['-R', resolved] : [resolved];
        child_process.spawn('open', args, { detached: true, stdio: 'ignore' }).unref();
    } else {
        const folderToOpen = (selectFile && fs.existsSync(resolved) && fs.statSync(resolved).isFile())
            ? path.dirname(resolved)
            : resolved;
        child_process.spawn('xdg-open', [folderToOpen], { detached: true, stdio: 'ignore' }).unref();
    }
}

// REST Endpoints for Recordings Management
app.post('/api/recordings/open', requireTrustedBrowser, (req, res) => {
    const targetFile = (req.body && req.body.filePath) || (lastRecordedFileStats && lastRecordedFileStats.filePath);
    try {
        if (targetFile && fs.existsSync(targetFile)) {
            openLocalTargetInOs(targetFile, true);
        } else {
            openLocalTargetInOs(recordingsDir, false);
        }
        res.json({ success: true });
    } catch (err) {
        console.error('[Recording] Error opening folder:', err.message);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/recordings/download/:filename', requireTrustedBrowser, (req, res) => {
    const filename = path.basename(req.params.filename);
    const targetPath = path.join(recordingsDir, filename);
    if (fs.existsSync(targetPath)) {
        res.download(targetPath, filename);
    } else {
        res.status(404).send('Recording file not found');
    }
});

// Hub Transfers and Local Recordings API
app.get('/api/hub/items', requireTrustedBrowser, (req, res) => {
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

app.post('/api/hub/cancel-download', requireTrustedBrowser, (req, res) => {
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

app.post('/api/hub/cancel-recording', requireTrustedBrowser, (req, res) => {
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

app.delete('/api/hub/recordings/:filename', requireTrustedBrowser, (req, res) => {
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

app.delete('/api/hub/downloads/:id', requireTrustedBrowser, (req, res) => {
    const id = req.params.id;
    downloadsHistory = downloadsHistory.filter(d => d.id !== id);
    saveDownloadsHistory();
    res.json({ success: true, id });
});

// Upgrade handling for WebSockets: Browser Dashboard (/ws-browser) & Phone Remote Tunnel (/ws-phone)
server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url, `http://${request.headers.host}`).pathname;
    if (pathname === '/ws-browser') {
        if (!isBrowserTrusted(request)) {
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }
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
            if (!ws.isAuthenticated || ws._isAuxiliaryTrackingSocket) return;
            const devId = ws.deviceId;
            const isActiveDeviceSocket = devId && connectedPhones.get(devId)?.ws === ws;
            if (isActiveDeviceSocket || !activePhoneWs || ws === activePhoneWs) {
                handleIncomingPhoneBinary(devId || getRoutingDefaultDeviceId(), data);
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
                const legacyToken = (phoneConfig.token || '').trim();

                const isPinValid = (pin && pin === expectedPin);
                const isTokenValid = (token && ((expectedToken && token === expectedToken) || (legacyToken && token === legacyToken)));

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
                        activeProbeTargetId = null;
                    }

                    // Multi-Device Fleet Registry: canonical ID backed by complete phone identity
                    const deviceId = candidateDeviceId;
                    const existingReg = knownDeviceRegistry.get(deviceId);
                    if (!incomingIdentity.packageName && existingReg && existingReg.identity && existingReg.identity.packageName) {
                        incomingIdentity.packageName = existingReg.identity.packageName;
                    }
                    const savedCustomName = (existingReg && typeof existingReg.customName === 'string' && existingReg.customName.trim())
                        ? existingReg.customName.trim()
                        : null;
                    ws.deviceId = deviceId;
                    ws.deviceName = savedCustomName || incomingIdentity.deviceName || msg.deviceName || 'Android Device';
                    ws.deviceModel = incomingIdentity.model || msg.model || ws.deviceName || 'Android';
                    ws.deviceIp = ws.isLan ? ws.cleanIp : (msg.lanIp || ws.cleanIp || 'Cloudflare WAN');

                    // Multi-app conflict guard on same physical phone:
                    // If the incoming app brings the external tracking media bridge (Project T), attach it as
                    // an auxiliary tracking socket on the existing device entry instead of 4003 blocking it.
                    if (connectedPhones.has(deviceId)) {
                        const existing = connectedPhones.get(deviceId);
                        const existingUuid = existing?.identity?.installUuid || '';
                        const incomingUuid = incomingIdentity?.installUuid || '';
                        if (existing && existing.ws && existing.ws !== ws) {
                            if (existing.ws.readyState === WebSocket.OPEN && existingUuid && incomingUuid && existingUuid !== incomingUuid) {
                                if (incomingIdentity.hasTrackingMedia) {
                                    if (existing.trackingWs && existing.trackingWs !== ws && existing.trackingWs.readyState === WebSocket.OPEN) {
                                        try { existing.trackingWs.close(1000, 'Replaced by newer tracking bridge session'); } catch (_) {}
                                    }
                                    ws.isAuthenticated = true;
                                    ws._isAuxiliaryTrackingSocket = true;
                                    ws._removedOrBlocked = false;
                                    ws.identity = incomingIdentity;
                                    existing.trackingWs = ws;
                                    console.log(`[Fleet] 📸 Attached Auxiliary Tracking Bridge (${incomingIdentity.packageName || incomingUuid.slice(0, 8)}) onto ${deviceId}`);
                                    try {
                                        ws.send(JSON.stringify({
                                            type: 'pair_response',
                                            success: true,
                                            auxiliaryRole: 'tracking_bridge',
                                            deviceToken: phoneConfig.deviceToken,
                                            pcName: os.hostname(),
                                            fps: 30
                                        }));
                                        ws.send(JSON.stringify({ action: 'get_tracking_sessions' }));
                                        ws.send(JSON.stringify({ action: 'get_tracked_apps' }));
                                    } catch (_) {}
                                    return;
                                }
                                console.warn(`[Fleet] ⚠️ Duplicate app instance paused for ${deviceId} (active=${existingUuid.slice(0, 8)}, challenger=${incomingUuid.slice(0, 8)}). Holding 4003 standby cooldown.`);
                                clearTimeout(authTimeout);
                                ws.isAuthenticated = false;
                                ws._removedOrBlocked = true;
                                try {
                                    ws.send(JSON.stringify({
                                        type: 'pair_response',
                                        success: false,
                                        blocked: true,
                                        blockedNonce: Date.now(),
                                        message: 'Another Integ®ate-RP instance on this device is already active.'
                                    }));
                                } catch (_) {}
                                try { ws.close(4003, 'Duplicate app instance standby'); } catch (_) {}
                                return;
                            }
                            try { existing.ws.close(1000, 'Replaced by reconnecting session'); } catch (_) {}
                        }
                    }

                    connectedPhones.set(deviceId, {
                        id: deviceId,
                        ws: ws,
                        name: ws.deviceName,
                        customName: savedCustomName || undefined,
                        model: ws.deviceModel,
                        ip: ws.deviceIp,
                        isLan: ws.isLan,
                        rtt: null,
                        avgRtt: null,
                        rttSamples: [],
                        lastRttAt: 0,
                        identity: incomingIdentity,
                        telemetry: telemetryCache || {},
                        lastSeen: Date.now(),
                        connectedAt: Date.now()
                    });

                    // Persist device and complete identity in the fleet registry
                    knownDeviceRegistry.set(deviceId, {
                        id: deviceId,
                        name: ws.deviceName,
                        customName: savedCustomName || undefined,
                        model: ws.deviceModel,
                        ip: ws.deviceIp,
                        isLan: ws.isLan,
                        rtt: null,
                        avgRtt: null,
                        identity: incomingIdentity,
                        telemetry: telemetryCache || {},
                        lastSeen: Date.now()
                    });
                    saveFleetRegistry();

                    // Record whether this phone APK supports v2 split screen/camera channels + tagged binary framing
                    const st = getPhoneStreamState(deviceId);
                    st.supportsSplitChannels = !!(msg.supportsSplitChannels || (Number(msg.protocolVersion) >= 2));

                    // Set as activePhoneWs if none exists or if it was the active device
                    if (!activePhoneWs || activePhoneWs.readyState !== WebSocket.OPEN || activePhoneWs.deviceId === deviceId) {
                        activePhoneWs = ws;
                        lastPhoneRttMs = getDeviceRtt(ws) ?? -1;
                    }
                    connectionState = 'CONNECTED';

                    broadcastFleetUpdate();

                    broadcastToBrowsers({
                        type: 'status_change',
                        state: 'CONNECTED',
                        rtt: getActivePhoneRtt(),
                        avgRtt: getActivePhoneAvgRtt(),
                        phoneConfig: { ...getSafePhoneConfig(), ip: ws.isLan ? ws.cleanIp : (phoneConfig.lanIp || getEffectiveConnectUrl() || 'WAN Tunnel'), isTunnel: !ws.isLan }
                    });
                    ws.send(JSON.stringify({
                        type: 'pair_response',
                        success: true,
                        deviceToken: phoneConfig.deviceToken,
                        pcName: os.hostname(),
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

                    try {
                        ws.send(JSON.stringify({ action: 'get_contacts' }));
                        ws.send(JSON.stringify({ action: 'get_macros' }));
                        if (!incomingIdentity.packageName) {
                            ws.send(JSON.stringify({ action: 'get_app_text_files' }));
                        }
                    } catch (_) {}

                    // Measure authentic live round-trip latency immediately on connect
                    measureDeviceRtt(ws, { force: true });
                    if (incomingIdentity && incomingIdentity.hasTrackingMedia) {
                        try {
                            ws.send(JSON.stringify({ action: 'get_tracking_sessions' }));
                            ws.send(JSON.stringify({ action: 'get_tracked_apps' }));
                        } catch (_) {}
                    }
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
                const hasTs = msg.timestamp !== undefined && msg.timestamp !== null && msg.timestamp !== '';
                const sentTime = hasTs ? Number(msg.timestamp) : NaN;
                let rtt = null;
                if (ws._pendingPings && Number.isFinite(sentTime) && ws._pendingPings.has(sentTime)) {
                    const startNs = ws._pendingPings.get(sentTime);
                    ws._pendingPings.delete(sentTime);
                    rtt = Math.max(1, Math.round(Number(process.hrtime.bigint() - startNs) / 1e6));
                } else if (Number.isFinite(sentTime) && sentTime > 0 && now >= sentTime && (now - sentTime) < 60000) {
                    rtt = Math.max(1, Math.round(now - sentTime));
                }

                if (!isValidRttMs(rtt)) {
                    return;
                }
                if (ws._isAuxiliaryTrackingSocket) {
                    return;
                }

                recordDeviceRttSample(ws, rtt);

                const isActiveTarget = (ws === activePhoneWs)
                    || (preferredActiveDeviceId ? preferredActiveDeviceId === ws.deviceId : (!activePhoneWs || activePhoneWs.deviceId === ws.deviceId));
                const devAvgRtt = getDeviceAvgRtt(ws) || rtt;
                const matchesProbeTarget = !activeProbeTargetId || activeProbeTargetId === ws.deviceId;
                const wasManualOrWakeProbe = !!(ws._manualProbePending || (activeProbeTimer && matchesProbeTarget));
                ws._manualProbePending = false;

                if (activeProbeTimer && matchesProbeTarget) {
                    clearInterval(activeProbeTimer);
                    activeProbeTimer = null;
                    activeProbeCount = 0;
                    activeProbeTargetId = null;
                }

                if (wasManualOrWakeProbe) {
                    console.log(`[Integ®ate-RP] ✅ Phone responded to probe with PONG (RTT: ${rtt}ms${ws.deviceId ? ', ' + ws.deviceId : ''})!`);
                }

                broadcastFleetUpdate();

                if (isActiveTarget) {
                    lastPhoneRttMs = rtt;
                    connectionState = 'CONNECTED';
                    broadcastToBrowsers({
                        type: 'status_change',
                        state: 'CONNECTED',
                        rtt,
                        avgRtt: devAvgRtt,
                        phoneConfig: { ...getSafePhoneConfig(), ip: ws.isLan ? ws.cleanIp : (phoneConfig.lanIp || getEffectiveConnectUrl() || 'WAN Tunnel'), isTunnel: !ws.isLan }
                    });
                }
                return;
            }

            // Self-healing: If an authenticated phone socket is communicating, guarantee presence in connectedPhones and activePhoneWs
            if (!ws._isAuxiliaryTrackingSocket && ws.deviceId && ws.readyState === WebSocket.OPEN) {
                const currentEntry = connectedPhones.get(ws.deviceId);
                if (!currentEntry || currentEntry.ws !== ws) {
                    connectedPhones.set(ws.deviceId, {
                        id: ws.deviceId,
                        ws: ws,
                        name: ws.deviceName || 'Android Device',
                        model: ws.deviceModel || 'Android',
                        ip: ws.deviceIp || (ws.isLan ? ws.cleanIp : 'Cloudflare WAN'),
                        isLan: !!ws.isLan,
                        rtt: null,
                        avgRtt: null,
                        rttSamples: [],
                        lastRttAt: 0,
                        telemetry: telemetryCache || {},
                        connectedAt: Date.now()
                    });
                    if (!activePhoneWs || activePhoneWs.readyState !== WebSocket.OPEN) {
                        activePhoneWs = ws;
                        connectionState = 'CONNECTED';
                        lastPhoneRttMs = getDeviceRtt(ws) ?? -1;
                    }
                    broadcastFleetUpdate();
                    broadcastToBrowsers({
                        type: 'status_change',
                        state: 'CONNECTED',
                        rtt: getActivePhoneRtt(),
                        avgRtt: getActivePhoneAvgRtt(),
                        phoneConfig: { ...getSafePhoneConfig(), ip: ws.isLan ? ws.cleanIp : (phoneConfig.lanIp || getEffectiveConnectUrl() || 'WAN Tunnel'), isTunnel: !ws.isLan }
                    });
                    measureDeviceRtt(ws, { force: true });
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
            if (ws._isAuxiliaryTrackingSocket) {
                const entry = connectedPhones.get(ws.deviceId);
                if (entry && entry.trackingWs === ws) {
                    entry.trackingWs = null;
                }
                console.log(`[Fleet] 📸 Auxiliary tracking bridge disconnected (${ws.deviceId}).`);
                return;
            }
            // Guard: Only delete from connectedPhones if the closing socket is the CURRENT active socket for this device!
            if (connectedPhones.get(ws.deviceId)?.ws === ws) {
                const devEntry = connectedPhones.get(ws.deviceId);
                if (devEntry && devEntry.trackingWs && devEntry.trackingWs.readyState === WebSocket.OPEN) {
                    const promoted = devEntry.trackingWs;
                    devEntry.trackingWs = null;
                    promoted._isAuxiliaryTrackingSocket = false;
                    devEntry.ws = promoted;
                    if (promoted.identity) devEntry.identity = promoted.identity;
                    if (activePhoneWs === ws) {
                        activePhoneWs = promoted;
                    }
                    console.log(`[Fleet] 📸 Promoted tracking bridge to primary socket for ${ws.deviceId}.`);
                    try { broadcastFleetUpdate(); } catch (_) {}
                    return;
                }
                if (knownDeviceRegistry.has(ws.deviceId)) {
                    const reg = knownDeviceRegistry.get(ws.deviceId);
                    reg.lastSeen = Date.now();
                    if (devEntry && devEntry.telemetry) reg.telemetry = devEntry.telemetry;
                    saveFleetRegistry();
                }
                connectedPhones.delete(ws.deviceId);
                console.log(`[Cloudflare Tunnel] 📱 Disconnected device ${ws.deviceId} removed from active fleet.`);
                for (const [upId, target] of activeUploadTargets.entries()) {
                    const targetDevId = (typeof target === 'string') ? target : target?.deviceId;
                    if (targetDevId === ws.deviceId) {
                        const fileName = (typeof target === 'object' && target?.fileName) ? target.fileName : 'file';
                        activeUploadTargets.delete(upId);
                        console.warn(`[Upload] Aborted ${fileName} (${upId}): ${ws.deviceId} disconnected (${code}).`);
                        broadcastToBrowsers({
                            type: 'phone_file_upload_status',
                            uploadId: upId,
                            fileName,
                            deviceId: ws.deviceId,
                            success: false,
                            error: `Phone disconnected during transfer (${code})`
                        });
                    }
                }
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
                lastPhoneRttMs = getDeviceRtt(nextWs) ?? -1;
                console.log(`[Fleet] Active phone seamlessly switched to connected device: ${nextWs.deviceName} (${nextWs.deviceId})`);
                broadcastToBrowsers({
                    type: 'status_change',
                    state: 'CONNECTED',
                    rtt: getDeviceRtt(nextWs),
                    avgRtt: getDeviceAvgRtt(nextWs),
                    phoneConfig: { ...getSafePhoneConfig(), ip: nextWs.deviceIp, isTunnel: !nextWs.isLan }
                });
            } else {
                activePhoneWs = null;
                connectionState = 'DISCONNECTED';
                lastPhoneRttMs = -1;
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
                    rtt: null,
                    avgRtt: null,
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
            const liveRtt = isValidRttMs(dev.rtt) ? dev.rtt : null;
            const liveAvgRtt = isValidRttMs(dev.avgRtt) ? dev.avgRtt : liveRtt;
            list.push({
                id: dev.id,
                name: dev.name,
                model: dev.model,
                ip: dev.ip,
                isLan: dev.isLan,
                rtt: liveRtt,
                avgRtt: liveAvgRtt,
                isOnline: true,
                isActive: curActiveId ? (curActiveId === dev.id) : (activePhoneWs === dev.ws),
                deviceAdminActive: !!dev.deviceAdminActive,
                isLocked: dev.isLocked !== undefined ? dev.isLocked : (dev.telemetry?.isLocked ?? false),
                isScreenOn: dev.isScreenOn !== undefined ? dev.isScreenOn : (dev.telemetry?.isScreenOn ?? true),
                activeApp: dev.activeApp || dev.telemetry?.activeApp || (dev.isLocked ? 'Lock Screen' : 'Home Screen'),
                activePackage: dev.activePackage || dev.telemetry?.activePackage || '',
                activeAlias: dev.activeAlias || dev.telemetry?.activeAlias || 'app_default',
                availableAliases: Array.isArray(dev.availableAliases) ? dev.availableAliases : null,
                identity: dev.identity || null,
                telemetry: dev.telemetry || {},
                lastSeen: dev.lastSeen || knownDeviceRegistry.get(id)?.lastSeen || Date.now()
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
                rtt: null,
                avgRtt: null,
                isOnline: false,
                isActive: Boolean(curActiveId && curActiveId === dev.id),
                deviceAdminActive: !!dev.deviceAdminActive,
                isLocked: dev.isLocked !== undefined ? dev.isLocked : (dev.telemetry?.isLocked ?? false),
                isScreenOn: dev.isScreenOn !== undefined ? dev.isScreenOn : (dev.telemetry?.isScreenOn ?? false),
                activeApp: dev.activeApp || dev.telemetry?.activeApp || 'Offline',
                activePackage: dev.activePackage || dev.telemetry?.activePackage || '',
                activeAlias: dev.activeAlias || dev.telemetry?.activeAlias || 'app_default',
                availableAliases: Array.isArray(dev.availableAliases) ? dev.availableAliases : null,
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
    if (typeof message === 'object' && message && message.deviceId) {
        if (connectedPhones.has(message.deviceId)) {
            const target = connectedPhones.get(message.deviceId);
            if (target && target.ws && target.ws.readyState === WebSocket.OPEN) {
                try {
                    target.ws.send(payload);
                    return true;
                } catch (_) {
                    return false;
                }
            }
        }
        return false;
    }
    if (activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) {
        try {
            activePhoneWs.send(payload);
            return true;
        } catch (_) {}
    }
    return false;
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
    broadcastToBrowsers({ type: 'status_change', state: connectionState, rtt: null, avgRtt: null });
    console.log(`[PC] Probing Phone daemon at ws://${cleanPhoneIp}:${phoneConfig.port}/ws...`);

    try {
        const phoneWsUrl = `ws://${cleanPhoneIp}:${phoneConfig.port}/ws?token=${encodeURIComponent(phoneConfig.deviceToken || phoneConfig.token)}&pin=${encodeURIComponent(phoneConfig.pairingPin || '')}`;
        phoneSocket = new WebSocket(phoneWsUrl, {
            handshakeTimeout: 3500
        });

        phoneSocket.on('open', () => {
            console.log('[PC] Successfully connected to Phone daemon over LAN!');
            connectionState = 'CONNECTED';
            broadcastToBrowsers({ type: 'status_change', state: connectionState, rtt: getActivePhoneRtt(), avgRtt: getActivePhoneAvgRtt(), phoneConfig: getSafePhoneConfig() });

            // Request initial telemetry and SMS history right away
            requestTelemetry();
            sendToPhone({ action: 'get_sms' });

            // Restore screen mode cleanly on reconnect without disturbing camera state
            if (currentMode && currentMode !== 'idle') {
                dispatchPhoneStreamCommand(getRoutingDefaultDeviceId(), 'set_screen_mode', { mode: currentMode });
            }
        });

        phoneSocket.on('message', (data, isBinary) => {
            if (isBinary) {
                handleIncomingPhoneBinary(getRoutingDefaultDeviceId(), data);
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
        lastPhoneRttMs = -1;
        broadcastToBrowsers({ type: 'status_change', state: connectionState, rtt: null, avgRtt: null });
    }
}

function isPhoneSocketOpen(deviceId) {
    if (phoneSocket && phoneSocket.readyState === WebSocket.OPEN) return true;
    if (deviceId) {
        const target = connectedPhones.get(deviceId);
        if (target && target.ws && target.ws.readyState === WebSocket.OPEN) return true;
        return !!(activePhoneWs && activePhoneWs.deviceId === deviceId && activePhoneWs.readyState === WebSocket.OPEN);
    }
    return !!(activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN);
}

function sendUploadErrorToClient(ws, msg, errorText) {
    const errPayload = {
        type: 'phone_file_upload_status',
        uploadId: msg.uploadId,
        fileName: msg.fileName || 'file',
        success: false,
        error: errorText
    };
    if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify(errPayload)); return; } catch (_) {}
    }
    broadcastToBrowsers(errPayload);
}

function sendToPhone(message) {
    if (typeof message === 'object' && message && message.deviceId) {
        if (connectedPhones.has(message.deviceId)) {
            const target = connectedPhones.get(message.deviceId);
            if (target && target.ws && target.ws.readyState === WebSocket.OPEN) {
                target.ws.send(JSON.stringify(message));
                return true;
            }
        }
    }
    if (phoneSocket && phoneSocket.readyState === WebSocket.OPEN &&
        (!message?.deviceId || !phoneSocket.deviceId || phoneSocket.deviceId === message.deviceId)) {
        phoneSocket.send(JSON.stringify(message));
        return true;
    }
    return broadcastToPhoneRemote(message);
}

function sendToPhoneTracking(message) {
    if (typeof message === 'object' && message && message.deviceId) {
        const entry = connectedPhones.get(message.deviceId);
        if (entry && entry.trackingWs && entry.trackingWs.readyState === WebSocket.OPEN) {
            entry.trackingWs.send(JSON.stringify(message));
            return true;
        }
    }
    return sendToPhone(message);
}

function isTrackingSocketOpen(deviceId) {
    const devId = deviceId || getRoutingDefaultDeviceId();
    if (devId) {
        const entry = connectedPhones.get(devId);
        if (entry && entry.trackingWs && entry.trackingWs.readyState === WebSocket.OPEN) return true;
    }
    return isPhoneSocketOpen(devId);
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

    if (ws && ws._isAuxiliaryTrackingSocket) {
        const auxAllowed = new Set([
            'tracking_sessions_list',
            'tracking_session_deleted',
            'tracking_image_data',
            'tracked_apps_list',
            'app_tracking_updated',
            'app_history_data',
            'action_result'
        ]);
        if (!auxAllowed.has(msg.type)) {
            return;
        }
    }

    switch (msg.type) {
        case 'telemetry':
            telemetryCache = msg.data;
            lastTelemetryTime = Date.now();
            if (senderDevId) {
                if (msg.supportsSplitChannels || Number(msg.protocolVersion) >= 2) {
                    getPhoneStreamState(senderDevId).supportsSplitChannels = true;
                }
                if (!connectedPhones.has(senderDevId) || connectedPhones.get(senderDevId)?.ws !== ws) {
                    if (ws && ws.readyState === WebSocket.OPEN) {
                        connectedPhones.set(senderDevId, {
                            id: senderDevId,
                            ws: ws,
                            name: ws.deviceName || 'Android Device',
                            model: ws.deviceModel || 'Android',
                            ip: ws.deviceIp || (ws.isLan ? ws.cleanIp : 'Cloudflare WAN'),
                            isLan: !!ws.isLan,
                            rtt: null,
                            avgRtt: null,
                            rttSamples: [],
                            lastRttAt: 0,
                            telemetry: telemetryCache || {},
                            lastSeen: Date.now(),
                            connectedAt: Date.now()
                        });
                        measureDeviceRtt(ws, { force: true });
                    }
                }
                if (connectedPhones.has(senderDevId)) {
                    connectedPhones.get(senderDevId).telemetry = telemetryCache;
                    connectedPhones.get(senderDevId).lastSeen = Date.now();
                    if (msg.accessibility !== undefined) {
                        connectedPhones.get(senderDevId).accessibility = msg.accessibility;
                    }
                    if (msg.deviceAdminActive !== undefined) {
                        connectedPhones.get(senderDevId).deviceAdminActive = !!msg.deviceAdminActive;
                    }
                    if (msg.isLocked !== undefined || msg.data?.isLocked !== undefined) {
                        connectedPhones.get(senderDevId).isLocked = msg.isLocked !== undefined ? !!msg.isLocked : !!msg.data?.isLocked;
                        connectedPhones.get(senderDevId).isScreenOn = msg.isScreenOn !== undefined ? !!msg.isScreenOn : (msg.data?.isScreenOn !== undefined ? !!msg.data.isScreenOn : true);
                        connectedPhones.get(senderDevId).activeApp = msg.activeApp || msg.data?.activeApp || (connectedPhones.get(senderDevId).isLocked ? 'Lock Screen' : 'Home Screen');
                        connectedPhones.get(senderDevId).activePackage = msg.activePackage || msg.data?.activePackage || '';
                    }
                    if (msg.activeAlias !== undefined) {
                        connectedPhones.get(senderDevId).activeAlias = msg.activeAlias;
                    }
                }
            }
            if (senderDevId && knownDeviceRegistry.has(senderDevId)) {
                const reg = knownDeviceRegistry.get(senderDevId);
                reg.telemetry = telemetryCache;
                reg.lastSeen = Date.now();
                if (msg.deviceAdminActive !== undefined) {
                    reg.deviceAdminActive = !!msg.deviceAdminActive;
                }
                if (msg.isLocked !== undefined || msg.data?.isLocked !== undefined) {
                    reg.isLocked = msg.isLocked !== undefined ? !!msg.isLocked : !!msg.data?.isLocked;
                    reg.isScreenOn = msg.isScreenOn !== undefined ? !!msg.isScreenOn : (msg.data?.isScreenOn !== undefined ? !!msg.data.isScreenOn : true);
                    reg.activeApp = msg.activeApp || msg.data?.activeApp || (reg.isLocked ? 'Lock Screen' : 'Home Screen');
                    reg.activePackage = msg.activePackage || msg.data?.activePackage || '';
                }
                if (msg.activeAlias !== undefined) {
                    reg.activeAlias = msg.activeAlias;
                }
                saveFleetRegistry();
            }
            if (connectionState !== 'CONNECTED' || !activePhoneWs || activePhoneWs.readyState !== WebSocket.OPEN) {
                connectionState = 'CONNECTED';
                if (ws && ws.readyState === WebSocket.OPEN) {
                    activePhoneWs = ws;
                    lastPhoneRttMs = getDeviceRtt(ws) ?? -1;
                }
                broadcastToBrowsers({
                    type: 'status_change',
                    state: 'CONNECTED',
                    rtt: getActivePhoneRtt(),
                    avgRtt: getActivePhoneAvgRtt(),
                    phoneConfig: { ...getSafePhoneConfig(), ip: (ws && ws.isLan) ? ws.cleanIp : (phoneConfig.lanIp || getEffectiveConnectUrl() || 'WAN Tunnel'), isTunnel: !(ws && ws.isLan) }
                });
            }
            console.log(`[PC] Received telemetry update from phone (${senderDevId || 'active'})`);
            broadcastToBrowsers({
                type: 'telemetry_update',
                deviceId: senderDevId,
                telemetry: telemetryCache,
                accessibility: msg.accessibility,
                deviceAdminActive: msg.deviceAdminActive !== undefined ? !!msg.deviceAdminActive : undefined,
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

        case 'incoming_sms': {
            const blockedSender = findBlockedNumberEntry(msg.sender);
            if (blockedSender) {
                console.log(`[Dialer] Muted incoming SMS alert from blocked number: ${msg.sender}`);
                smsHistoryCache.unshift({ ...msg, isBlocked: true });
                break;
            }
            console.log(`[PC] Incoming SMS from ${msg.sender}: ${msg.body}`);
            smsHistoryCache.unshift(msg);
            broadcastToBrowsers({
                type: 'sms_alert',
                sms: msg
            });
            break;
        }

        case 'blocked_numbers_list': {
            if (typeof msg.callScreeningActive === 'boolean') {
                phoneCallScreeningActive = msg.callScreeningActive;
            }
            const phoneList = Array.isArray(msg.numbers) ? msg.numbers : [];
            let dirty = false;
            let phoneMissingPcRules = false;
            const phoneKeys = new Set();
            for (const item of phoneList) {
                const digits = normalizePhoneDigits(item && (item.digitsKey || item.number));
                if (!digits) continue;
                const key = digits.length >= 10 ? digits.slice(-10) : digits;
                phoneKeys.add(key);
                const existing = blockedNumbers.get(key);
                if (existing) {
                    const nextCount = Math.max(existing.blockedCallsCount || 0, Number(item.blockedCallsCount) || 0);
                    const nextLast = Math.max(existing.lastBlockedAt || 0, Number(item.lastBlockedAt) || 0);
                    if (nextCount !== existing.blockedCallsCount || nextLast !== existing.lastBlockedAt) {
                        existing.blockedCallsCount = nextCount;
                        existing.lastBlockedAt = nextLast;
                        dirty = true;
                    }
                    if (!existing.label && item.label) {
                        existing.label = item.label;
                        dirty = true;
                    }
                } else {
                    blockedNumbers.set(key, {
                        id: item.id || `blk_${item.blockedAt || Date.now()}`,
                        number: item.number || digits,
                        digitsKey: digits,
                        label: item.label || '',
                        blockedAt: item.blockedAt || Date.now(),
                        blockedCallsCount: Number(item.blockedCallsCount) || 0,
                        lastBlockedAt: Number(item.lastBlockedAt) || 0
                    });
                    dirty = true;
                }
            }
            for (const pcKey of blockedNumbers.keys()) {
                if (!phoneKeys.has(pcKey)) {
                    phoneMissingPcRules = true;
                    break;
                }
            }
            if (dirty) saveBlockedNumbers();
            if (phoneMissingPcRules && !msg._syncedFromPc) {
                syncBlockedNumbersToConnectedPhones();
            }
            broadcastBlockedNumbers();
            break;
        }

        case 'blocked_call_intercepted': {
            const matched = findBlockedNumberEntry(msg.number);
            if (matched) {
                matched.blockedCallsCount = Math.max((matched.blockedCallsCount || 0) + 1, Number(msg.blockedCallsCount) || 0);
                matched.lastBlockedAt = msg.timestamp || Date.now();
                saveBlockedNumbers();
            }
            console.log(`[Dialer] Phone silently blocked call from ${msg.number}${msg.label ? ' (' + msg.label + ')' : ''}`);
            broadcastToBrowsers({
                type: 'blocked_call_intercepted',
                number: msg.number,
                label: msg.label || (matched ? matched.label : ''),
                timestamp: msg.timestamp || Date.now()
            });
            broadcastBlockedNumbers();
            break;
        }

        case 'contacts_list_chunk': {
            const devKey = senderDevId || getFallbackDeviceId() || 'default';
            const syncId = String(msg.syncId || 'chunk_sync').trim();
            const chunkIndex = Math.max(0, parseInt(msg.chunkIndex, 10) || 0);
            const totalChunks = Math.max(1, parseInt(msg.totalChunks, 10) || 1);
            const totalCount = Math.max(0, parseInt(msg.totalCount, 10) || 0);
            const batch = Array.isArray(msg.contacts) ? msg.contacts : [];
            const bufKey = `${devKey}::${syncId}`;

            if (!pendingContactSyncBuffers.has(bufKey)) {
                // Evict stale buffers for this same device if a newer syncId begins
                for (const [k, v] of pendingContactSyncBuffers.entries()) {
                    if (v.deviceId === devKey) pendingContactSyncBuffers.delete(k);
                }
                pendingContactSyncBuffers.set(bufKey, {
                    deviceId: devKey,
                    chunks: new Array(totalChunks),
                    receivedChunks: 0,
                    totalChunks,
                    totalCount,
                    createdAt: Date.now()
                });
            }

            const buf = pendingContactSyncBuffers.get(bufKey);
            if (chunkIndex < buf.totalChunks && !buf.chunks[chunkIndex]) {
                buf.chunks[chunkIndex] = batch;
                buf.receivedChunks += 1;
            }
            const receivedCount = buf.chunks.reduce((sum, ch) => sum + (Array.isArray(ch) ? ch.length : 0), 0);

            if (buf.receivedChunks < buf.totalChunks) {
                broadcastToBrowsers({
                    type: 'contacts_sync_progress',
                    deviceId: devKey,
                    receivedCount,
                    totalCount: Math.max(totalCount, receivedCount),
                    chunkIndex,
                    totalChunks: buf.totalChunks
                });
                break;
            }

            const fullList = [];
            for (const ch of buf.chunks) {
                if (Array.isArray(ch)) fullList.push(...ch);
            }
            pendingContactSyncBuffers.delete(bufKey);
            deviceContacts.set(devKey, fullList);
            if (devKey === (activePhoneWs ? activePhoneWs.deviceId : devKey)) {
                contactsCache = fullList;
            }
            console.log(`[PC] Synced all ${fullList.length} contacts from phone (${devKey}) across ${buf.totalChunks} chunk(s)`);
            broadcastToBrowsers({
                type: 'contacts_update',
                deviceId: devKey,
                replace: true,
                totalCount: fullList.length,
                contacts: fullList
            });
            break;
        }

        case 'contacts_list': {
            const devKey = senderDevId || getFallbackDeviceId() || 'default';
            const list = Array.isArray(msg.contacts) ? msg.contacts : [];
            deviceContacts.set(devKey, list);
            if (devKey === (activePhoneWs ? activePhoneWs.deviceId : devKey)) {
                contactsCache = list;
            }
            console.log(`[PC] Cached ${list.length} contacts from phone (${devKey})`);
            broadcastToBrowsers({
                type: 'contacts_update',
                deviceId: devKey,
                replace: true,
                totalCount: list.length,
                contacts: list
            });
            break;
        }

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
                deviceId: senderDevId || msg.deviceId || null,
                path: msg.path,
                files: msg.files,
                allFilesAccess: msg.allFilesAccess
            });
            break;

        case 'file_list_chunk':
            broadcastToBrowsers({
                type: 'file_list_chunk',
                deviceId: senderDevId || msg.deviceId || null,
                listId: msg.listId,
                path: msg.path,
                chunkIndex: msg.chunkIndex,
                totalChunks: msg.totalChunks,
                totalCount: msg.totalCount,
                allFilesAccess: msg.allFilesAccess,
                files: msg.files
            });
            break;

        case 'phone_file_upload_ack':
            broadcastToBrowsers(msg);
            break;

        case 'phone_file_upload_status':
            if (msg.uploadId) activeUploadTargets.delete(msg.uploadId);
            if (msg.success) {
                console.log(`[Upload] ✅ Completed ${msg.fileName || 'file'} (${msg.size || 0} bytes)`);
            } else {
                console.warn(`[Upload] ❌ Failed ${msg.fileName || 'file'}: ${msg.error || 'Unknown error'}`);
            }
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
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
            console.log(`[PC] 📷 Camera status update (${senderDevId || 'phone'}): facing=${msg.facing}, streaming=${msg.streaming}`);
            if (senderDevId) {
                getPhoneStreamState(senderDevId).cameraActive = (msg.streaming !== false);
            }
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
            break;

        case 'camera_inventory':
            console.log(`[PC] 📷 Camera inventory (${senderDevId || 'phone'}): ${(msg.cameras || []).length} lenses available`);
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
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
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
            break;

        case 'location_update':
            locationCache = msg;
            console.log(`[PC] 📍 GPS Location update: lat=${msg.latitude}, lon=${msg.longitude}, acc=${msg.accuracy}m, prov=${msg.provider}`);
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
            break;

        case 'device_admin_state': {
            const active = !!msg.active;
            if (senderDevId && connectedPhones.has(senderDevId)) {
                connectedPhones.get(senderDevId).deviceAdminActive = active;
            }
            if (senderDevId && knownDeviceRegistry.has(senderDevId)) {
                knownDeviceRegistry.get(senderDevId).deviceAdminActive = active;
                saveFleetRegistry();
            }
            if (msg.disableRequested) {
                console.warn(`[Security] ⚠️ Device Admin disable requested on ${senderDevId || 'phone'}`);
            } else {
                console.log(`[Security] 🛡️ Device Admin state on ${senderDevId || 'phone'}: active=${active}`);
            }
            broadcastToBrowsers({
                type: 'device_admin_state',
                deviceId: senderDevId || msg.deviceId || null,
                active,
                disableRequested: !!msg.disableRequested,
                timestamp: msg.timestamp || Date.now()
            });
            broadcastFleetUpdate();
            break;
        }

        case 'device_admin_action_result':
            if (typeof msg.active === 'boolean' && senderDevId) {
                if (connectedPhones.has(senderDevId)) {
                    connectedPhones.get(senderDevId).deviceAdminActive = msg.active;
                }
                if (knownDeviceRegistry.has(senderDevId)) {
                    knownDeviceRegistry.get(senderDevId).deviceAdminActive = msg.active;
                    saveFleetRegistry();
                }
                broadcastFleetUpdate();
            }
            console.log(`[Security] 🛡️ Device Admin action (${msg.action}) on ${senderDevId || 'phone'}: success=${msg.success} (${msg.message || ''})`);
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
            break;

        case 'device_wipe_status':
            console.warn(`[Security] 🚨 Device wipe status from ${senderDevId || 'phone'}: success=${msg.success} (${msg.message || ''})`);
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
            break;

        case 'action_result':
            console.log(`[PC] ✅ Action result from ${senderDevId || 'phone'}: ${msg.action} => success=${msg.success} (${msg.target || ''})${msg.error ? ' [Error: ' + msg.error + ']' : ''}`);
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId
            });
            break;

        case 'app_text_files_list': {
            if (senderDevId && Array.isArray(msg.files)) {
                let detectedPkg = '';
                for (const f of msg.files) {
                    const p = f && typeof f.path === 'string' ? f.path : '';
                    const m = p.match(/(?:Android\/data|data\/user\/\d+|data\/data)\/([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+)\//);
                    if (m && m[1]) {
                        detectedPkg = m[1];
                        break;
                    }
                }
                if (detectedPkg) {
                    let updatedPkg = false;
                    const live = connectedPhones.get(senderDevId);
                    if (live && live.identity && !live.identity.packageName) {
                        live.identity.packageName = detectedPkg;
                        updatedPkg = true;
                    }
                    const reg = knownDeviceRegistry.get(senderDevId);
                    if (reg && reg.identity && !reg.identity.packageName) {
                        reg.identity.packageName = detectedPkg;
                        saveFleetRegistry();
                        updatedPkg = true;
                    }
                    if (updatedPkg) {
                        broadcastFleetUpdate();
                    }
                }
            }
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
            break;
        }

        case 'app_text_file_content':
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
            break;

        case 'tracking_sessions_list': {
            const devId = senderDevId || msg.deviceId || null;
            if (devId) {
                const phoneList = Array.isArray(msg.sessions) ? msg.sessions : [];
                lastPhoneSessionsByDevice.set(devId, {
                    supported: msg.supported !== false,
                    sessions: phoneList,
                    ts: Date.now()
                });
                scheduleTrackingVaultOffload(devId, phoneList);
                broadcastToBrowsers(buildMergedTrackingListPayload(devId, msg));
            } else {
                broadcastToBrowsers({ ...msg, deviceId: null });
            }
            break;
        }

        case 'tracking_session_deleted': {
            const devId = senderDevId || msg.deviceId || null;
            const sessId = msg.sessionId ? String(msg.sessionId) : '';
            if (sessId) {
                evictTrackingRamCache(devId, sessId);
            }
            if (devId && Array.isArray(msg.sessions)) {
                lastPhoneSessionsByDevice.set(devId, {
                    supported: msg.supported !== false,
                    sessions: msg.sessions,
                    ts: Date.now()
                });
            }
            const purgeKey = `${devId || ''}::${sessId}`;
            const silentExpiry = silentPhonePurgeSessions.get(purgeKey);
            if (silentExpiry) {
                silentPhonePurgeSessions.delete(purgeKey);
                if (devId) {
                    broadcastToBrowsers(buildMergedTrackingListPayload(devId, msg));
                }
                break;
            }
            if (alreadyNotifiedUserDeletes.delete(purgeKey)) {
                if (devId) {
                    broadcastToBrowsers(buildMergedTrackingListPayload(devId, msg));
                }
                break;
            }
            if (devId) {
                const merged = buildMergedTrackingListPayload(devId, msg);
                broadcastToBrowsers({
                    ...msg,
                    deviceId: devId,
                    supported: merged.supported,
                    sessions: merged.sessions
                });
            } else {
                broadcastToBrowsers({ ...msg, deviceId: null });
            }
            break;
        }

        case 'tracking_image_data': {
            const reqId = msg.requestId ? String(msg.requestId) : '';
            const pending = reqId ? pendingTrackingImages.get(reqId) : null;
            if (pending) {
                pendingTrackingImages.delete(reqId);
                clearTimeout(pending.timer);
                if (msg.success && msg.base64) {
                    const buf = Buffer.from(String(msg.base64), 'base64');
                    const mimeType = msg.mimeType || 'image/webp';
                    if (trackingImageCache.size >= MAX_TRACKING_IMAGE_CACHE) {
                        const oldestKey = trackingImageCache.keys().next().value;
                        if (oldestKey) trackingImageCache.delete(oldestKey);
                    }
                    trackingImageCache.set(pending.cacheKey, { buf, mimeType, ts: Date.now() });
                    pending.resolve({ buf, mimeType });
                } else {
                    pending.reject(new Error(msg.error || 'Image unavailable'));
                }
            }
            break;
        }

        case 'app_alias_status':
            console.log(`[Alias] Status from ${senderDevId || 'phone'}: activeAlias=${msg.activeAlias || '?'}, success=${msg.success !== false}${msg.error ? ' (' + msg.error + ')' : ''}`);
            if (senderDevId) {
                if (connectedPhones.has(senderDevId)) {
                    const entry = connectedPhones.get(senderDevId);
                    if (msg.activeAlias) entry.activeAlias = msg.activeAlias;
                    if (Array.isArray(msg.availableAliases)) entry.availableAliases = msg.availableAliases;
                }
                if (knownDeviceRegistry.has(senderDevId)) {
                    const reg = knownDeviceRegistry.get(senderDevId);
                    if (msg.activeAlias) reg.activeAlias = msg.activeAlias;
                    if (Array.isArray(msg.availableAliases)) reg.availableAliases = msg.availableAliases;
                    saveFleetRegistry();
                }
                broadcastFleetUpdate();
            }
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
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
            broadcastToBrowsers({
                ...msg,
                deviceId: senderDevId || msg.deviceId || null
            });
            break;

        default:
            broadcastToBrowsers(
                (msg && typeof msg === 'object' && senderDevId && !msg.deviceId)
                    ? { ...msg, deviceId: senderDevId }
                    : msg
            );
            break;
    }
}

let lastSmsQueryTime = 0;

// Browser connection handling
wssBrowser.on('connection', (ws, request) => {
    let initialChannel = 'none';
    let initialDevId = null;
    try {
        if (request && request.url) {
            const parsedUrl = new URL(request.url, 'http://localhost');
            const ch = (parsedUrl.searchParams.get('channel') || '').toLowerCase();
            if (ch === 'screen' || ch === 'camera') initialChannel = ch;
            const dId = parsedUrl.searchParams.get('deviceId');
            if (dId && dId.trim()) initialDevId = dId.trim();
        }
    } catch (_) {}
    ws.streamChannel = initialChannel;
    ws.subscribedDeviceId = initialDevId;
    console.log(`[PC] Browser connected to local Web Controller (channel=${ws.streamChannel}${ws.subscribedDeviceId ? ', deviceId=' + ws.subscribedDeviceId : ''})`);
    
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
        rtt: getActivePhoneRtt(),
        avgRtt: getActivePhoneAvgRtt(),
        phoneConfig: effectivePhoneConfig,
        setupState: buildSetupStateSnapshot(true),
        telemetry: telemetryCache,
        lastTelemetryTime,
        mode: currentMode,
        screenMode: currentMode,
        quality: streamQuality,
        skeletonTree: currentSkeletonTree,
        smsHistory: smsHistoryCache,
        contacts: activeOrFirstDevId ? getDeviceContacts(activeOrFirstDevId) : contactsCache,
        deviceContacts: Object.fromEntries(deviceContacts),
        screenWidth: phoneScreenWidth,
        screenHeight: phoneScreenHeight,
        isRinging: isPhoneRinging,
        location: locationCache,
        fleet: getFleetList(),
        blockedDevices: getBlockedDevicesList(),
        blockedNumbers: getBlockedNumbersList(),
        callScreeningActive: phoneCallScreeningActive,
        deviceAdminActive: Boolean(activeOrFirstDevId && connectedPhones.get(activeOrFirstDevId)?.deviceAdminActive),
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
        measureAllConnectedDevicesRtt({ maxAgeMs: 5000 });
        if (Date.now() - lastSmsQueryTime > 20000) {
            lastSmsQueryTime = Date.now();
            sendToPhone({ action: 'get_sms' });
        }
        if (!activeOrFirstDevId || getDeviceContacts(activeOrFirstDevId).length === 0) {
            sendToPhone({ action: 'get_contacts', deviceId: activeOrFirstDevId });
        }
        sendToPhone({ action: 'get_screen_metrics' });
        sendToPhone({ action: 'get_macros' });
    } else if (connectedPhones.size > 0) {
        measureAllConnectedDevicesRtt({ maxAgeMs: 5000 });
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
            handleBrowserMessage(msg, ws);
        } catch (err) {
            console.error('[PC] Error handling browser message:', err);
        }
    });

    ws.on('close', () => {
        const closedChannel = ws.streamChannel || 'none';
        const closedDeviceId = ws.subscribedDeviceId || getRoutingDefaultDeviceId();
        console.log(`[PC] Browser tab disconnected (channel=${closedChannel}).`);
        // Debounce auto-stop per channel with grace period so closing Camera never halts Screen and vice versa
        if (closedChannel === 'screen' || closedChannel === 'camera') {
            scheduleChannelIdleCheck(closedChannel, closedDeviceId, 2500);
        }
    });
});

function handleBrowserMessage(msg, ws = null) {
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
                        lastPhoneRttMs = getDeviceRtt(target.ws) ?? -1;
                        console.log(`[Fleet] Active device switched by console to: ${target.name} (${target.id})`);
                        broadcastToBrowsers({
                            type: 'status_change',
                            state: 'CONNECTED',
                            rtt: getDeviceRtt(target.ws),
                            avgRtt: getDeviceAvgRtt(target.ws),
                            phoneConfig: { ...getSafePhoneConfig(), ip: target.ip, isTunnel: !target.isLan }
                        });
                        measureDeviceRtt(target.ws, { force: true });
                        requestTelemetry();
                        sendToPhone({ action: 'get_screen_metrics' });
                        sendToPhone({ action: 'refresh_skeleton' });
                        sendToPhone({ action: 'get_macros', deviceId: msg.deviceId });
                        if (getDeviceContacts(msg.deviceId).length === 0) {
                            sendToPhone({ action: 'get_contacts', deviceId: msg.deviceId });
                        }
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
                    macros: getDeviceMacros(msg.deviceId),
                    contacts: getDeviceContacts(msg.deviceId)
                });
            }
            break;

        case 'get_fleet':
            broadcastFleetUpdate();
            measureAllConnectedDevicesRtt({ maxAgeMs: 2000 });
            break;

        case 'get_blocked_devices':
            broadcastBlockedDevices();
            break;

        case 'get_blocked_numbers':
            broadcastBlockedNumbers();
            if ((activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN) || connectedPhones.size > 0) {
                sendToPhone({ action: 'get_blocked_numbers', deviceId: msg.deviceId });
            }
            break;

        case 'block_number': {
            const rawNum = (msg.number || '').toString().trim();
            const label = (msg.label || '').toString().trim();
            const entry = blockPhoneNumberRule(rawNum, label);
            if (entry) {
                console.log(`[Dialer] Blocked phone number: ${entry.number}${entry.label ? ' (' + entry.label + ')' : ''}`);
                for (const dev of connectedPhones.values()) {
                    if (dev && dev.ws && dev.ws.readyState === WebSocket.OPEN) {
                        try {
                            dev.ws.send(JSON.stringify({
                                action: 'block_number',
                                number: entry.number,
                                label: entry.label
                            }));
                        } catch (_) {}
                    }
                }
                broadcastBlockedNumbers();
            }
            break;
        }

        case 'unblock_number': {
            const rawTarget = (msg.number || msg.id || '').toString().trim();
            const removed = unblockPhoneNumberRule(rawTarget);
            if (removed) {
                console.log(`[Dialer] Unblocked phone number: ${removed.number}${removed.label ? ' (' + removed.label + ')' : ''}`);
            }
            for (const dev of connectedPhones.values()) {
                if (dev && dev.ws && dev.ws.readyState === WebSocket.OPEN) {
                    try {
                        dev.ws.send(JSON.stringify({
                            action: 'unblock_number',
                            number: (removed && removed.number) || rawTarget
                        }));
                    } catch (_) {}
                }
            }
            broadcastBlockedNumbers();
            break;
        }

        case 'request_call_screening_role':
            sendToPhone({ action: 'request_call_screening_role', deviceId: msg.deviceId });
            break;

        case 'rename_device': {
            const targetDevId = (msg.deviceId || '').toString().trim();
            const rawName = (msg.name !== undefined ? String(msg.name) : '').replace(/[\r\n\t]+/g, ' ').trim();
            const cleanName = rawName.slice(0, 48).trim();
            const replyErr = (message) => {
                if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({
                        type: 'device_renamed',
                        success: false,
                        deviceId: targetDevId || null,
                        message
                    }));
                }
            };
            if (!targetDevId) {
                replyErr('Missing target deviceId');
                break;
            }
            if (!cleanName) {
                replyErr('Device name cannot be empty');
                break;
            }
            const liveEntry = connectedPhones.get(targetDevId);
            const regEntry = knownDeviceRegistry.get(targetDevId);
            if (!liveEntry && !regEntry) {
                replyErr('Device not found in fleet registry');
                break;
            }
            if (liveEntry) {
                liveEntry.name = cleanName;
                liveEntry.customName = cleanName;
                if (liveEntry.ws) {
                    liveEntry.ws.deviceName = cleanName;
                }
            }
            if (regEntry) {
                regEntry.name = cleanName;
                regEntry.customName = cleanName;
            } else if (liveEntry) {
                knownDeviceRegistry.set(targetDevId, {
                    id: targetDevId,
                    name: cleanName,
                    customName: cleanName,
                    model: liveEntry.model || 'Android',
                    ip: liveEntry.ip || 'Cloudflare WAN',
                    isLan: !!liveEntry.isLan,
                    rtt: isValidRttMs(liveEntry.rtt) ? liveEntry.rtt : null,
                    avgRtt: isValidRttMs(liveEntry.avgRtt) ? liveEntry.avgRtt : null,
                    identity: liveEntry.identity || null,
                    telemetry: liveEntry.telemetry || {},
                    lastSeen: liveEntry.lastSeen || Date.now()
                });
            }
            saveFleetRegistry();
            console.log(`[Fleet] Renamed device ${targetDevId} -> "${cleanName}"`);
            broadcastToBrowsers({
                type: 'device_renamed',
                success: true,
                deviceId: targetDevId,
                name: cleanName
            });
            broadcastFleetUpdate();
            break;
        }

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
                    preferredActiveDeviceId = targetDevId;
                    lastPhoneRttMs = getDeviceRtt(targetDev.ws) ?? -1;
                    measureDeviceRtt(targetDev.ws, { probe: 1, force: true });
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
                broadcastToBrowsers({
                    type: 'status_change',
                    state: connectionState,
                    rtt: getActivePhoneRtt(),
                    avgRtt: getActivePhoneAvgRtt(),
                    phoneConfig: getSafePhoneConfig()
                });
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
            measureAllConnectedDevicesRtt({ maxAgeMs: 2000 });
            break;

        case 'subscribe_stream': {
            if (ws) {
                const prevChannel = ws.streamChannel || 'none';
                const prevDevId = ws.subscribedDeviceId || getRoutingDefaultDeviceId();
                const rawCh = String(msg.channel || 'none').toLowerCase();
                const nextChannel = (rawCh === 'camera' || rawCh === 'screen') ? rawCh : 'none';
                const nextDevId = (typeof msg.deviceId === 'string' && msg.deviceId.trim()) ? msg.deviceId.trim() : null;
                ws.streamChannel = nextChannel;
                ws.subscribedDeviceId = nextDevId;
                const resolvedNextDev = nextDevId || getRoutingDefaultDeviceId();
                if (prevChannel !== 'none' && (prevChannel !== nextChannel || prevDevId !== resolvedNextDev)) {
                    scheduleChannelIdleCheck(prevChannel, prevDevId, 1200);
                }
            }
            break;
        }

        case 'start_recording':
            startServerRecording(msg.deviceId || ws.subscribedDeviceId || preferredActiveDeviceId || getRoutingDefaultDeviceId());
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
            startServerCameraRecording(msg.width, msg.height, msg.deviceId);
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

        case 'set_screen_mode': {
            const reqMode = msg.mode || 'silent';
            const devId = msg.deviceId || getRoutingDefaultDeviceId();
            const st = getPhoneStreamState(devId);
            st.screenMode = reqMode;
            st.screenPaused = (reqMode === 'idle');
            st.lastRequestedChannel = 'screen';
            if (!msg.deviceId || devId === getRoutingDefaultDeviceId()) {
                currentMode = reqMode;
            }
            console.log(`[PC] Screen mode requested -> ${reqMode}${msg.deviceId ? ' (' + msg.deviceId + ')' : ''}`);
            dispatchPhoneStreamCommand(msg.deviceId || devId, 'set_screen_mode', { mode: reqMode });
            break;
        }

        case 'start_screen':
        case 'resume_screen': {
            const devId = msg.deviceId || getRoutingDefaultDeviceId();
            const st = getPhoneStreamState(devId);
            const targetMode = msg.mode || (st.screenMode === 'idle' ? 'silent' : st.screenMode);
            st.screenMode = targetMode;
            st.screenPaused = false;
            st.lastRequestedChannel = 'screen';
            if (!msg.deviceId || devId === getRoutingDefaultDeviceId()) {
                currentMode = targetMode;
            }
            dispatchPhoneStreamCommand(msg.deviceId || devId, msg.action, { mode: targetMode });
            break;
        }

        case 'pause_screen':
        case 'stop_screen': {
            const devId = msg.deviceId || getRoutingDefaultDeviceId();
            const st = getPhoneStreamState(devId);
            st.screenPaused = true;
            dispatchPhoneStreamCommand(msg.deviceId || devId, msg.action);
            break;
        }

        case 'start_camera': {
            const devId = msg.deviceId || getRoutingDefaultDeviceId();
            const st = getPhoneStreamState(devId);
            st.cameraActive = true;
            st.lastRequestedChannel = 'camera';
            if (ws) {
                ws.streamChannel = 'camera';
                if (msg.deviceId) ws.subscribedDeviceId = msg.deviceId;
            }
            console.log(`[PC] Camera start requested${msg.deviceId ? ' (' + msg.deviceId + ')' : ''}`);
            dispatchPhoneStreamCommand(msg.deviceId || devId, 'start_camera', {
                front: msg.front,
                target: msg.target
            });
            break;
        }

        case 'stop_camera': {
            const devId = msg.deviceId || getRoutingDefaultDeviceId();
            const st = getPhoneStreamState(devId);
            st.cameraActive = false;
            console.log(`[PC] Camera stop requested${msg.deviceId ? ' (' + msg.deviceId + ')' : ''}`);
            dispatchPhoneStreamCommand(msg.deviceId || devId, 'stop_camera');
            break;
        }

        case 'set_mode': {
            const devId = msg.deviceId || getRoutingDefaultDeviceId();
            const st = getPhoneStreamState(devId);
            if (msg.mode === 'camera') {
                st.cameraActive = true;
                st.lastRequestedChannel = 'camera';
                if (ws) {
                    ws.streamChannel = 'camera';
                    if (msg.deviceId) ws.subscribedDeviceId = msg.deviceId;
                }
                console.log(`[PC] Camera mode requested (compat) -> camera${msg.deviceId ? ' (' + msg.deviceId + ')' : ''}`);
                dispatchPhoneStreamCommand(msg.deviceId || devId, 'start_camera', { front: msg.front });
            } else {
                const reqMode = msg.mode || 'silent';
                st.screenMode = reqMode;
                st.screenPaused = (reqMode === 'idle');
                st.lastRequestedChannel = 'screen';
                if (!msg.deviceId || devId === getRoutingDefaultDeviceId()) {
                    currentMode = reqMode;
                }
                console.log(`[PC] Mode requested -> ${reqMode}${msg.deviceId ? ' (' + msg.deviceId + ')' : ''}`);
                dispatchPhoneStreamCommand(msg.deviceId || devId, 'set_screen_mode', { mode: reqMode });
                broadcastToBrowsers({ type: 'mode_changed', mode: reqMode, deviceId: devId || null });
            }
            break;
        }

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
        case 'get_installed_apps':
        case 'get_app_icons':
        case 'get_device_permissions':
        case 'request_device_permission':
        case 'get_tracked_apps':
        case 'set_app_tracking':
        case 'get_app_history':
            sendToPhoneTracking({ ...msg, deviceId: msg.deviceId || (ws && ws.subscribedDeviceId) || getRoutingDefaultDeviceId() });
            break;
        case 'open_app':
        case 'uninstall_app':
        case 'clear_app_data':
        case 'get_app_text_files':
        case 'read_app_text_file':
            sendToPhone(msg);
            break;
        case 'get_tracking_sessions': {
            const targetDevId = msg.deviceId || (ws && ws.subscribedDeviceId) || getRoutingDefaultDeviceId();
            if (targetDevId && ws && ws.readyState === WebSocket.OPEN) {
                const cachedPayload = buildMergedTrackingListPayload(targetDevId, null);
                if (cachedPayload.sessions.length > 0 || !isTrackingSocketOpen(targetDevId)) {
                    ws.send(JSON.stringify(cachedPayload));
                }
            }
            if (targetDevId && isTrackingSocketOpen(targetDevId)) {
                sendToPhoneTracking({ ...msg, deviceId: targetDevId });
            }
            break;
        }
        case 'get_tracking_image': {
            const targetDevId = msg.deviceId || (ws && ws.subscribedDeviceId) || getRoutingDefaultDeviceId();
            if (targetDevId && isTrackingSocketOpen(targetDevId)) {
                sendToPhoneTracking({ ...msg, deviceId: targetDevId });
            }
            break;
        }
        case 'delete_tracking_session': {
            const targetDevId = msg.deviceId || (ws && ws.subscribedDeviceId) || getRoutingDefaultDeviceId();
            const targetSessId = typeof msg.sessionId === 'string' ? msg.sessionId.trim() : '';
            if (!targetDevId || !targetSessId) break;

            const outcome = deleteSingleTrackingSession(targetDevId, targetSessId, { forceForwardToPhone: true });
            if (outcome.skippedLive) {
                if (ws && ws.readyState === WebSocket.OPEN) {
                    const merged = buildMergedTrackingListPayload(targetDevId, null);
                    ws.send(JSON.stringify({
                        type: 'tracking_session_deleted',
                        deviceId: targetDevId,
                        sessionId: targetSessId,
                        success: false,
                        error: 'Live sessions cannot be deleted',
                        supported: merged.supported,
                        sessions: merged.sessions
                    }));
                }
                break;
            }

            const mergedAfter = buildMergedTrackingListPayload(targetDevId, null);
            broadcastToBrowsers({
                type: 'tracking_session_deleted',
                deviceId: targetDevId,
                sessionId: targetSessId,
                success: outcome.removed,
                supported: mergedAfter.supported,
                sessions: mergedAfter.sessions
            });
            break;
        }
        case 'delete_all_tracking_sessions': {
            const targetDevId = msg.deviceId || (ws && ws.subscribedDeviceId) || getRoutingDefaultDeviceId();
            if (!targetDevId) break;

            const vaultMap = getDeviceVaultMap(targetDevId);
            const cachedPhone = lastPhoneSessionsByDevice.get(targetDevId);
            const phoneList = (cachedPhone && Array.isArray(cachedPhone.sessions)) ? cachedPhone.sessions : [];

            const candidateIds = new Set();
            for (const sessId of vaultMap.keys()) {
                if (sessId) candidateIds.add(sessId);
            }
            for (const s of phoneList) {
                if (s && s.sessionId) candidateIds.add(s.sessionId);
            }

            let deletedCount = 0;
            let skippedLiveCount = 0;
            for (const sessId of candidateIds) {
                const outcome = deleteSingleTrackingSession(targetDevId, sessId, { forceForwardToPhone: false });
                if (outcome.skippedLive) {
                    skippedLiveCount++;
                } else if (outcome.removed) {
                    deletedCount++;
                }
            }

            const mergedAfter = buildMergedTrackingListPayload(targetDevId, null);
            broadcastToBrowsers({
                type: 'tracking_sessions_deleted_all',
                deviceId: targetDevId,
                deletedCount,
                skippedLiveCount,
                success: deletedCount > 0 || (candidateIds.size > 0 && skippedLiveCount === 0),
                supported: mergedAfter.supported,
                sessions: mergedAfter.sessions
            });
            break;
        }
        case 'get_app_alias':
        case 'set_app_alias': {
            const targetDevId = msg.deviceId || (ws && ws.subscribedDeviceId) || getRoutingDefaultDeviceId();
            if (msg.action === 'set_app_alias') {
                console.log(`[Alias] Dispatching set_app_alias -> ${targetDevId || 'active'}: ${msg.aliasKey || ''}`);
            }
            if (!isPhoneSocketOpen(targetDevId) || !sendToPhone({ ...msg, deviceId: targetDevId })) {
                if (msg.action === 'set_app_alias' && ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({
                        type: 'app_alias_status',
                        success: false,
                        deviceId: targetDevId || null,
                        error: 'Target phone is offline'
                    }));
                }
            }
            break;
        }
        case 'phone_file_upload_start': {
            const targetDevId = msg.deviceId || (ws && ws.subscribedDeviceId) || getRoutingDefaultDeviceId();
            if (!isPhoneSocketOpen(targetDevId)) {
                sendUploadErrorToClient(ws, msg, 'Target phone is offline');
                break;
            }
            if (msg.uploadId && targetDevId) {
                activeUploadTargets.set(msg.uploadId, { deviceId: targetDevId, fileName: msg.fileName || 'file' });
            }
            console.log(`[Upload] 🚀 Starting ${msg.fileName || 'file'} (${msg.totalSize || 0} bytes) -> ${targetDevId || 'active'}`);
            if (!sendToPhone({ ...msg, deviceId: targetDevId })) {
                if (msg.uploadId) activeUploadTargets.delete(msg.uploadId);
                sendUploadErrorToClient(ws, msg, 'Failed to dispatch upload start to phone');
            }
            break;
        }
        case 'phone_file_upload_chunk':
        case 'phone_file_upload_complete':
        case 'cancel_phone_file_upload': {
            const targetEntry = msg.uploadId ? activeUploadTargets.get(msg.uploadId) : null;
            const entryDevId = (typeof targetEntry === 'string') ? targetEntry : targetEntry?.deviceId;
            const pinnedDevId = msg.deviceId || entryDevId || (ws && ws.subscribedDeviceId) || getRoutingDefaultDeviceId();
            if (msg.action === 'cancel_phone_file_upload' && msg.uploadId) {
                activeUploadTargets.delete(msg.uploadId);
            }
            if (!isPhoneSocketOpen(pinnedDevId) || !sendToPhone({ ...msg, deviceId: pinnedDevId })) {
                if (msg.uploadId) activeUploadTargets.delete(msg.uploadId);
                if (msg.action !== 'cancel_phone_file_upload') {
                    sendUploadErrorToClient(ws, msg, 'Phone disconnected during transfer');
                }
            }
            break;
        }
        case 'file_copy':
        case 'file_move':
        case 'file_delete':
        case 'file_rename':
        case 'install_apk':
        case 'get_staged_update_apk':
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

        case 'lock_device':
        case 'disable_device_admin': {
            const devId = (msg.deviceId && String(msg.deviceId).trim()) || getRoutingDefaultDeviceId();
            const target = devId ? connectedPhones.get(devId) : null;
            if (!target || !target.ws || target.ws.readyState !== WebSocket.OPEN) {
                if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({
                        type: 'device_admin_action_result',
                        action: msg.action,
                        deviceId: devId || null,
                        success: false,
                        message: 'Target phone is offline or unavailable'
                    }));
                }
                break;
            }
            try {
                target.ws.send(JSON.stringify({ ...msg, deviceId: devId }));
            } catch (err) {
                if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({
                        type: 'device_admin_action_result',
                        action: msg.action,
                        deviceId: devId,
                        success: false,
                        message: err.message || 'Failed forwarding Device Admin command'
                    }));
                }
            }
            break;
        }

        case 'wipe_device': {
            const targetDevId = (msg.deviceId && String(msg.deviceId).trim()) || '';
            const confirmPhrase = (msg.confirmPhrase && String(msg.confirmPhrase).trim()) || '';
            const failWipe = (message) => {
                if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({
                        type: 'device_wipe_status',
                        deviceId: targetDevId || null,
                        success: false,
                        message
                    }));
                }
            };
            if (!targetDevId) {
                failWipe('Explicit target deviceId is required for factory wipe');
                break;
            }
            if (confirmPhrase !== 'WIPE') {
                failWipe('Factory wipe rejected: confirmation phrase mismatch');
                break;
            }
            const target = connectedPhones.get(targetDevId);
            if (!target || !target.ws || target.ws.readyState !== WebSocket.OPEN) {
                failWipe('Target device is offline — cannot execute remote factory wipe');
                break;
            }
            console.warn(`[Security] 🚨 Forwarding confirmed wipe_device to ${target.name} (${targetDevId})`);
            try {
                target.ws.send(JSON.stringify({
                    action: 'wipe_device',
                    deviceId: targetDevId,
                    confirmPhrase: 'WIPE'
                }));
            } catch (err) {
                failWipe(err.message || 'Failed dispatching wipe_device command');
            }
            break;
        }

        case 'stop_stream':
        case 'pause_stream': {
            const devId = msg.deviceId || getRoutingDefaultDeviceId();
            const st = getPhoneStreamState(devId);
            if (msg.channel === 'camera') {
                st.cameraActive = false;
                dispatchPhoneStreamCommand(msg.deviceId || devId, 'stop_camera');
            } else {
                st.screenPaused = true;
                dispatchPhoneStreamCommand(msg.deviceId || devId, msg.action === 'stop_stream' ? 'stop_screen' : 'pause_screen');
            }
            break;
        }
        case 'resume_stream':
        case 'start_stream': {
            const devId = msg.deviceId || getRoutingDefaultDeviceId();
            const st = getPhoneStreamState(devId);
            if (msg.channel === 'camera') {
                st.cameraActive = true;
                st.lastRequestedChannel = 'camera';
                dispatchPhoneStreamCommand(msg.deviceId || devId, 'start_camera', { front: msg.front });
            } else {
                const targetMode = msg.mode || (st.screenMode === 'idle' ? 'silent' : st.screenMode);
                st.screenMode = targetMode;
                st.screenPaused = false;
                st.lastRequestedChannel = 'screen';
                dispatchPhoneStreamCommand(msg.deviceId || devId, 'start_screen', { mode: targetMode });
            }
            break;
        }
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

// Tracking Session Image Cache, Persistent PC Vault & HTTP Proxy
const TRACKER_VAULT_DIR = path.join(__dirname, 'tracker_vault');
const MAX_TRACKING_IMAGE_CACHE = 100;
const trackingImageCache = new Map();
const pendingTrackingImages = new Map();
const inflightTrackingFetches = new Map();
const trackerVaultByDevice = new Map();
const lastPhoneSessionsByDevice = new Map();
const activeSessionOffloads = new Map();
const silentPhonePurgeSessions = new Map();
const alreadyNotifiedUserDeletes = new Map();
const deletedTrackerTombstones = new Map();
const offloadRetryCooldowns = new Map();
let nextTrackingReqSeq = 1;

function sanitizeVaultSegment(seg) {
    if (typeof seg !== 'string') return '';
    const trimmed = seg.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
        return '';
    }
    return trimmed.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function getDeviceVaultMap(deviceId) {
    const devKey = String(deviceId || '').trim();
    if (!devKey) return new Map();
    if (trackerVaultByDevice.has(devKey)) {
        return trackerVaultByDevice.get(devKey);
    }
    const map = new Map();
    trackerVaultByDevice.set(devKey, map);
    const safeDev = sanitizeVaultSegment(devKey);
    if (!safeDev) return map;
    const devDir = path.join(TRACKER_VAULT_DIR, safeDev);
    if (!fs.existsSync(devDir)) return map;

    try {
        const entries = fs.readdirSync(devDir, { withFileTypes: true });
        for (const ent of entries) {
            if (!ent.isDirectory()) continue;
            const sessDir = path.join(devDir, ent.name);
            const metaPath = path.join(sessDir, 'meta.json');
            if (!fs.existsSync(metaPath)) {
                try {
                    const st = fs.statSync(sessDir);
                    if (Date.now() - st.mtimeMs > 60000) {
                        fs.rmSync(sessDir, { recursive: true, force: true });
                    }
                } catch (_) {}
                continue;
            }
            try {
                const rawMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                if (!rawMeta || !rawMeta.sessionId || !Array.isArray(rawMeta.frames) || rawMeta.frames.length === 0) continue;
                const relToFileMap = new Map();
                for (const f of rawMeta.frames) {
                    if (f && f.relativeFilePath && f.vaultFileName) {
                        const filePath = path.join(sessDir, f.vaultFileName);
                        if (fs.existsSync(filePath)) {
                            relToFileMap.set(f.relativeFilePath, {
                                filePath,
                                mimeType: f.mimeType || (f.vaultFileName.endsWith('.png') ? 'image/png' : (f.vaultFileName.endsWith('.jpg') ? 'image/jpeg' : 'image/webp'))
                            });
                        }
                    }
                }
                if (relToFileMap.size === 0) continue;
                map.set(rawMeta.sessionId, {
                    meta: {
                        ...rawMeta,
                        source: 'pc_vault',
                        status: 'ARCHIVED'
                    },
                    sessDir,
                    relToFileMap
                });
            } catch (_) {}
        }
    } catch (_) {}
    return map;
}

function isPhoneSessionEndedForOffload(sess, allSessions) {
    if (!sess) return false;
    const st = String(sess.status || '').toUpperCase();
    if (st !== 'LIVE' && st !== 'ACTIVE') return true;
    const startMs = Number(sess.startedAtEpochMs) || 0;
    let lastMs = Number(sess.endedAtEpochMs) || 0;
    if (Array.isArray(sess.frames)) {
        for (const f of sess.frames) {
            const ts = Number(f && f.capturedAtEpochMs) || 0;
            if (ts > lastMs) lastMs = ts;
        }
    }
    const list = Array.isArray(allSessions) ? allSessions : [];
    if (list.some(other => other && other.sessionId !== sess.sessionId && (Number(other.startedAtEpochMs) || 0) > startMs)) {
        return true;
    }
    if (lastMs > 0 && (Date.now() - lastMs) > 2 * 60 * 1000) {
        return true;
    }
    return false;
}

function pruneTombstones() {
    const now = Date.now();
    for (const [k, exp] of deletedTrackerTombstones.entries()) {
        if (exp <= now) deletedTrackerTombstones.delete(k);
    }
    for (const [k, exp] of silentPhonePurgeSessions.entries()) {
        if (exp <= now) silentPhonePurgeSessions.delete(k);
    }
    for (const [k, exp] of alreadyNotifiedUserDeletes.entries()) {
        if (exp <= now) alreadyNotifiedUserDeletes.delete(k);
    }
    for (const [k, exp] of offloadRetryCooldowns.entries()) {
        if (exp <= now) offloadRetryCooldowns.delete(k);
    }
}

function evictTrackingRamCache(deviceId, sessionId) {
    if (!sessionId) return;
    const sessToken = String(sessionId);
    const devPrefix = deviceId ? `${deviceId}::` : '';
    for (const key of trackingImageCache.keys()) {
        if (key.includes(sessToken) && (!devPrefix || key.startsWith(devPrefix))) {
            trackingImageCache.delete(key);
        }
    }
}

function deleteVaultSession(deviceId, sessionId) {
    const map = getDeviceVaultMap(deviceId);
    const entry = map.get(sessionId);
    let removed = false;
    if (entry) {
        map.delete(sessionId);
        removed = true;
    }
    const safeDev = sanitizeVaultSegment(deviceId);
    const safeSess = sanitizeVaultSegment(sessionId);
    if (safeDev && safeSess) {
        const targetDir = path.join(TRACKER_VAULT_DIR, safeDev, safeSess);
        if (fs.existsSync(targetDir)) {
            try {
                fs.rmSync(targetDir, { recursive: true, force: true });
                removed = true;
            } catch (_) {}
        }
    }
    return removed;
}

function deleteSingleTrackingSession(targetDevId, targetSessId, { forceForwardToPhone = false } = {}) {
    const cachedPhone = lastPhoneSessionsByDevice.get(targetDevId);
    const phoneList = (cachedPhone && Array.isArray(cachedPhone.sessions)) ? cachedPhone.sessions : [];
    const phoneMatch = phoneList.find(s => s && s.sessionId === targetSessId);
    if (phoneMatch && !isPhoneSessionEndedForOffload(phoneMatch, phoneList)) {
        return { skippedLive: true, removed: false };
    }

    const delKey = `${targetDevId}::${targetSessId}`;
    deletedTrackerTombstones.set(delKey, Date.now() + 5 * 60 * 1000);
    const deletedVault = deleteVaultSession(targetDevId, targetSessId);
    evictTrackingRamCache(targetDevId, targetSessId);
    if (cachedPhone && Array.isArray(cachedPhone.sessions)) {
        cachedPhone.sessions = cachedPhone.sessions.filter(s => s && s.sessionId !== targetSessId);
    }

    let forwardedToPhone = false;
    const shouldForwardToPhone = isTrackingSocketOpen(targetDevId) && (forceForwardToPhone || !!phoneMatch || !deletedVault);
    if (shouldForwardToPhone) {
        alreadyNotifiedUserDeletes.set(delKey, Date.now() + 60000);
        forwardedToPhone = !!sendToPhoneTracking({
            action: 'delete_tracking_session',
            sessionId: targetSessId,
            deviceId: targetDevId
        });
        if (!forwardedToPhone) alreadyNotifiedUserDeletes.delete(delKey);
    }

    return { skippedLive: false, removed: !!(deletedVault || forwardedToPhone) };
}

function buildMergedTrackingListPayload(deviceId, phoneMsg) {
    pruneTombstones();
    const vaultMap = getDeviceVaultMap(deviceId);
    const cachedPhone = phoneMsg && Array.isArray(phoneMsg.sessions)
        ? phoneMsg
        : lastPhoneSessionsByDevice.get(deviceId);
    const phoneSessions = cachedPhone && Array.isArray(cachedPhone.sessions) ? cachedPhone.sessions : [];

    const mergedById = new Map();
    for (const s of phoneSessions) {
        if (!s || !s.sessionId) continue;
        if (deletedTrackerTombstones.has(`${deviceId}::${s.sessionId}`)) continue;
        const vaultEntry = vaultMap.get(s.sessionId);
        if (vaultEntry) {
            mergedById.set(s.sessionId, vaultEntry.meta);
        } else {
            mergedById.set(s.sessionId, s);
        }
    }
    for (const [sessId, vaultEntry] of vaultMap.entries()) {
        if (deletedTrackerTombstones.has(`${deviceId}::${sessId}`)) continue;
        if (!mergedById.has(sessId)) {
            mergedById.set(sessId, vaultEntry.meta);
        }
    }

    const sessions = Array.from(mergedById.values());
    const isPhoneOnline = isTrackingSocketOpen(deviceId);
    const phoneSupported = phoneMsg && typeof phoneMsg.supported === 'boolean'
        ? phoneMsg.supported
        : (cachedPhone ? cachedPhone.supported !== false : false);
    const hasVaultSessions = vaultMap.size > 0;

    return {
        type: 'tracking_sessions_list',
        deviceId: deviceId || null,
        offline: !isPhoneOnline,
        supported: !!(phoneSupported || hasVaultSessions || sessions.length > 0),
        sessions,
        timestamp: Date.now()
    };
}

async function offloadSingleSessionToVault(deviceId, sess) {
    const safeDev = sanitizeVaultSegment(deviceId);
    const safeSess = sanitizeVaultSegment(sess.sessionId);
    const frames = Array.isArray(sess.frames) ? sess.frames : [];
    if (!safeDev || !safeSess || frames.length === 0) return false;

    const delKey = `${deviceId}::${sess.sessionId}`;
    if (deletedTrackerTombstones.has(delKey)) return false;

    const vaultMap = getDeviceVaultMap(deviceId);
    if (vaultMap.has(sess.sessionId)) {
        if (!silentPhonePurgeSessions.has(delKey) && isTrackingSocketOpen(deviceId)) {
            silentPhonePurgeSessions.set(delKey, Date.now() + 90000);
            sendToPhoneTracking({ action: 'delete_tracking_session', sessionId: sess.sessionId, deviceId });
        }
        return true;
    }

    const sessDir = path.join(TRACKER_VAULT_DIR, safeDev, safeSess);
    fs.mkdirSync(sessDir, { recursive: true });

    const fetched = new Array(frames.length);
    let cursor = 0;
    let failed = false;
    const workerCount = Math.min(2, frames.length);

    async function worker() {
        while (cursor < frames.length && !failed) {
            if (deletedTrackerTombstones.has(delKey)) {
                failed = true;
                return;
            }
            const idx = cursor++;
            const f = frames[idx];
            const relPath = f && typeof f.relativeFilePath === 'string' ? f.relativeFilePath.trim() : '';
            if (!relPath) {
                failed = true;
                return;
            }
            try {
                const { buf, mimeType } = await fetchTrackingImageFromPhone(deviceId, relPath);
                if (!Buffer.isBuffer(buf) || buf.length === 0) {
                    failed = true;
                    return;
                }
                fetched[idx] = { frame: f, buf, mimeType: mimeType || 'image/webp', idx };
            } catch (_) {
                failed = true;
                return;
            }
        }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (failed || deletedTrackerTombstones.has(delKey) || fetched.some(item => !item || !item.buf || item.buf.length === 0)) {
        if (!fs.existsSync(path.join(sessDir, 'meta.json'))) {
            try { fs.rmSync(sessDir, { recursive: true, force: true }); } catch (_) {}
        }
        offloadRetryCooldowns.set(delKey, Date.now() + 30000);
        return false;
    }

    const relToFileMap = new Map();
    const metaFrames = [];
    let totalBytes = 0;
    try {
        for (const item of fetched) {
            const f = item.frame;
            const ext = item.mimeType === 'image/png' ? 'png' : (item.mimeType === 'image/jpeg' ? 'jpg' : 'webp');
            const seqNum = typeof f.sequenceIndex === 'number' ? f.sequenceIndex : item.idx;
            const hashSlug = crypto.createHash('sha1').update(String(f.relativeFilePath)).digest('hex').slice(0, 8);
            const vaultFileName = `frame_${String(seqNum).padStart(5, '0')}_${hashSlug}.${ext}`;
            const filePath = path.join(sessDir, vaultFileName);
            await fs.promises.writeFile(filePath, item.buf);
            const stat = await fs.promises.stat(filePath);
            if (!stat || stat.size !== item.buf.length || stat.size <= 0) {
                throw new Error('Verified file size mismatch after write');
            }
            totalBytes += item.buf.length;
            relToFileMap.set(f.relativeFilePath, { filePath, mimeType: item.mimeType });
            metaFrames.push({
                sequenceIndex: seqNum,
                capturedAtEpochMs: Number(f.capturedAtEpochMs) || 0,
                relativeFilePath: f.relativeFilePath,
                vaultFileName,
                mimeType: item.mimeType,
                widthPx: Number(f.widthPx) || 0,
                heightPx: Number(f.heightPx) || 0,
                fileSizeBytes: item.buf.length
            });
        }

        const firstTs = Number(sess.startedAtEpochMs) || (metaFrames[0] ? metaFrames[0].capturedAtEpochMs : Date.now());
        const maxFrameTs = metaFrames.reduce((m, x) => Math.max(m, x.capturedAtEpochMs || 0), 0);
        const endTs = Math.max(Number(sess.endedAtEpochMs) || 0, maxFrameTs, firstTs);
        const durMs = Math.max(Number(sess.durationMs) || 0, endTs - firstTs);

        const metaObj = {
            version: 1,
            sessionId: sess.sessionId,
            deviceId,
            packageName: sess.packageName || '',
            appName: sess.appName || sess.packageName || 'App',
            startedAtEpochMs: firstTs,
            endedAtEpochMs: endTs,
            durationMs: durMs,
            frameCount: metaFrames.length,
            status: 'ARCHIVED',
            source: 'pc_vault',
            archivedAtEpochMs: Date.now(),
            frames: metaFrames
        };

        const metaPath = path.join(sessDir, 'meta.json');
        const tmpMetaPath = path.join(sessDir, 'meta.json.tmp');
        await fs.promises.writeFile(tmpMetaPath, JSON.stringify(metaObj));
        await fs.promises.rename(tmpMetaPath, metaPath);

        if (deletedTrackerTombstones.has(delKey)) {
            deleteVaultSession(deviceId, sess.sessionId);
            return false;
        }

        vaultMap.set(sess.sessionId, {
            meta: metaObj,
            sessDir,
            relToFileMap
        });

        const cachedPhone = lastPhoneSessionsByDevice.get(deviceId);
        if (cachedPhone && Array.isArray(cachedPhone.sessions)) {
            cachedPhone.sessions = cachedPhone.sessions.filter(s => s && s.sessionId !== sess.sessionId);
        }

        const sizeKb = Math.max(1, Math.round(totalBytes / 1024));
        console.log(`[TrackerVault] 💾 Archived ${metaObj.appName} (${metaFrames.length} shots, ${sizeKb} KB) for ${deviceId}; purging phone copy.`);

        if (isTrackingSocketOpen(deviceId)) {
            silentPhonePurgeSessions.set(delKey, Date.now() + 90000);
            sendToPhoneTracking({
                action: 'delete_tracking_session',
                sessionId: sess.sessionId,
                deviceId
            });
        }
        broadcastToBrowsers(buildMergedTrackingListPayload(deviceId, null));
        return true;
    } catch (err) {
        if (!fs.existsSync(path.join(sessDir, 'meta.json'))) {
            try { fs.rmSync(sessDir, { recursive: true, force: true }); } catch (_) {}
        }
        offloadRetryCooldowns.set(delKey, Date.now() + 30000);
        console.warn(`[TrackerVault] Offload aborted for ${sess.sessionId}: ${err.message}`);
        return false;
    }
}

function scheduleTrackingVaultOffload(deviceId, phoneSessions) {
    if (!deviceId || !Array.isArray(phoneSessions) || phoneSessions.length === 0) return;
    pruneTombstones();
    const vaultMap = getDeviceVaultMap(deviceId);

    for (const sess of phoneSessions) {
        if (!sess || !sess.sessionId) continue;
        const lockKey = `${deviceId}::${sess.sessionId}`;
        if (deletedTrackerTombstones.has(lockKey)) continue;
        if (!isPhoneSessionEndedForOffload(sess, phoneSessions)) continue;

        if (vaultMap.has(sess.sessionId)) {
            if (!silentPhonePurgeSessions.has(lockKey) && isTrackingSocketOpen(deviceId)) {
                silentPhonePurgeSessions.set(lockKey, Date.now() + 90000);
                sendToPhoneTracking({ action: 'delete_tracking_session', sessionId: sess.sessionId, deviceId });
            }
            continue;
        }
        if (activeSessionOffloads.has(lockKey) || offloadRetryCooldowns.has(lockKey)) continue;
        if (!Array.isArray(sess.frames) || sess.frames.length === 0) continue;

        const job = offloadSingleSessionToVault(deviceId, sess).finally(() => {
            activeSessionOffloads.delete(lockKey);
        });
        activeSessionOffloads.set(lockKey, job);
    }
}

async function resolveTrackingImage(deviceId, relPath) {
    const devId = deviceId || getRoutingDefaultDeviceId() || 'default';
    const cacheKey = `${devId}::${relPath}`;
    const cached = trackingImageCache.get(cacheKey);
    if (cached) {
        trackingImageCache.delete(cacheKey);
        trackingImageCache.set(cacheKey, cached);
        return { buf: cached.buf, mimeType: cached.mimeType };
    }

    const vaultMap = getDeviceVaultMap(devId);
    for (const entry of vaultMap.values()) {
        const hit = entry.relToFileMap.get(relPath);
        if (hit && hit.filePath) {
            try {
                const buf = await fs.promises.readFile(hit.filePath);
                if (buf && buf.length > 0) {
                    if (trackingImageCache.size >= MAX_TRACKING_IMAGE_CACHE) {
                        const oldestKey = trackingImageCache.keys().next().value;
                        if (oldestKey) trackingImageCache.delete(oldestKey);
                    }
                    trackingImageCache.set(cacheKey, { buf, mimeType: hit.mimeType, ts: Date.now() });
                    return { buf, mimeType: hit.mimeType };
                }
            } catch (_) {}
        }
    }

    return fetchTrackingImageFromPhone(devId, relPath);
}

function fetchTrackingImageFromPhone(deviceId, relPath) {
    const devId = deviceId || getRoutingDefaultDeviceId() || 'default';
    const cacheKey = `${devId}::${relPath}`;
    const cached = trackingImageCache.get(cacheKey);
    if (cached) {
        // Refresh LRU order
        trackingImageCache.delete(cacheKey);
        trackingImageCache.set(cacheKey, cached);
        return Promise.resolve({ buf: cached.buf, mimeType: cached.mimeType });
    }
    const existingFetch = inflightTrackingFetches.get(cacheKey);
    if (existingFetch) return existingFetch;

    const promise = new Promise((resolve, reject) => {
        if (!isTrackingSocketOpen(devId)) {
            reject(new Error('Target device offline'));
            return;
        }
        const requestId = `trk_${Date.now()}_${nextTrackingReqSeq++}`;
        const timer = setTimeout(() => {
            if (pendingTrackingImages.delete(requestId)) {
                reject(new Error('Timed out fetching tracking image'));
            }
        }, 15000);
        pendingTrackingImages.set(requestId, { resolve, reject, timer, cacheKey });
        const sent = sendToPhoneTracking({
            action: 'get_tracking_image',
            path: relPath,
            requestId,
            deviceId: devId
        });
        if (!sent) {
            clearTimeout(timer);
            pendingTrackingImages.delete(requestId);
            reject(new Error('Failed dispatching image request'));
        }
    }).finally(() => {
        inflightTrackingFetches.delete(cacheKey);
    });

    inflightTrackingFetches.set(cacheKey, promise);
    return promise;
}

const ZIP_CRC32_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[i] = c >>> 0;
    }
    return t;
})();

function zipCrc32(buf) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) {
        crc = ZIP_CRC32_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function buildStoreZipBuffer(entries) {
    const now = new Date();
    const dosTime = ((now.getHours() & 0x1F) << 11) | ((now.getMinutes() & 0x3F) << 5) | ((now.getSeconds() >> 1) & 0x1F);
    const dosDate = ((Math.max(0, now.getFullYear() - 1980) & 0x7F) << 9) | (((now.getMonth() + 1) & 0x0F) << 5) | (now.getDate() & 0x1F);
    const localChunks = [];
    const centralChunks = [];
    let offset = 0;

    for (const item of entries) {
        const nameBuf = Buffer.from(String(item.name || 'frame.webp'), 'utf8');
        const dataBuf = Buffer.isBuffer(item.buf) ? item.buf : Buffer.from(item.buf || '');
        const crc = zipCrc32(dataBuf);

        const lh = Buffer.alloc(30 + nameBuf.length);
        lh.writeUInt32LE(0x04034B50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0x0800, 6);
        lh.writeUInt16LE(0, 8);
        lh.writeUInt16LE(dosTime, 10);
        lh.writeUInt16LE(dosDate, 12);
        lh.writeUInt32LE(crc, 14);
        lh.writeUInt32LE(dataBuf.length, 18);
        lh.writeUInt32LE(dataBuf.length, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        lh.writeUInt16LE(0, 28);
        nameBuf.copy(lh, 30);

        const cd = Buffer.alloc(46 + nameBuf.length);
        cd.writeUInt32LE(0x02014B50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0x0800, 8);
        cd.writeUInt16LE(0, 10);
        cd.writeUInt16LE(dosTime, 12);
        cd.writeUInt16LE(dosDate, 14);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(dataBuf.length, 20);
        cd.writeUInt32LE(dataBuf.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt16LE(0, 30);
        cd.writeUInt16LE(0, 32);
        cd.writeUInt16LE(0, 34);
        cd.writeUInt16LE(0, 36);
        cd.writeUInt32LE(0, 38);
        cd.writeUInt32LE(offset, 42);
        nameBuf.copy(cd, 46);

        localChunks.push(lh, dataBuf);
        centralChunks.push(cd);
        offset += lh.length + dataBuf.length;
    }

    const cdBuf = Buffer.concat(centralChunks);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054B50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localChunks, cdBuf, eocd]);
}

app.get('/api/tracking-image', requireTrustedBrowser, async (req, res) => {
    const relPath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId.trim() : (getRoutingDefaultDeviceId() || '');
    if (!relPath || !deviceId) {
        return res.status(400).send('Missing deviceId or path');
    }
    try {
        const { buf, mimeType } = await resolveTrackingImage(deviceId, relPath);
        res.setHeader('Content-Type', mimeType || 'image/webp');
        res.setHeader('Cache-Control', 'private, max-age=300');
        return res.status(200).send(buf);
    } catch (err) {
        return res.status(404).send(err.message || 'Not found');
    }
});

app.post('/api/tracking-session/download', requireTrustedBrowser, async (req, res) => {
    try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : (getRoutingDefaultDeviceId() || '');
        const frames = Array.isArray(body.frames) ? body.frames.slice(0, 500) : [];
        if (!deviceId || frames.length === 0) {
            return res.status(400).json({ error: 'Missing deviceId or frames' });
        }

        const results = new Array(frames.length);
        let cursor = 0;
        const workerCount = Math.min(4, frames.length);
        async function worker() {
            while (cursor < frames.length) {
                const idx = cursor++;
                const f = frames[idx];
                const relPath = f && typeof f.relativeFilePath === 'string' ? f.relativeFilePath.trim() : '';
                if (!relPath) continue;
                try {
                    const { buf, mimeType } = await resolveTrackingImage(deviceId, relPath);
                    const ext = mimeType === 'image/png' ? 'png' : (mimeType === 'image/jpeg' ? 'jpg' : 'webp');
                    const seqPad = String(idx + 1).padStart(String(frames.length).length < 2 ? 2 : String(frames.length).length, '0');
                    const ts = f.capturedAtEpochMs ? new Date(Number(f.capturedAtEpochMs)) : null;
                    let tsSlug = '';
                    if (ts && !isNaN(ts.getTime())) {
                        const pad2 = n => String(n).padStart(2, '0');
                        tsSlug = `_${pad2(ts.getHours())}-${pad2(ts.getMinutes())}-${pad2(ts.getSeconds())}`;
                    }
                    results[idx] = { name: `${seqPad}${tsSlug}.${ext}`, buf };
                } catch (_) {}
            }
        }
        await Promise.all(Array.from({ length: workerCount }, () => worker()));

        const entries = results.filter(Boolean);
        if (entries.length === 0) {
            return res.status(404).json({ error: 'Could not retrieve any session images from device' });
        }

        const zipBuf = buildStoreZipBuffer(entries);
        const safeApp = String(body.appName || 'Session').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'Session';
        const d = body.startedAtEpochMs ? new Date(Number(body.startedAtEpochMs)) : new Date();
        const pad2 = n => String(n).padStart(2, '0');
        const dateTag = !isNaN(d.getTime())
            ? `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}-${pad2(d.getMinutes())}`
            : String(Date.now());
        const outFilename = `T_${safeApp}_${dateTag}.zip`;

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${outFilename}"`);
        res.setHeader('Content-Length', String(zipBuf.length));
        return res.status(200).send(zipBuf);
    } catch (err) {
        return res.status(500).json({ error: err.message || 'Failed preparing session zip' });
    }
});

// REST APIs
app.get('/api/status', requireTrustedBrowser, (req, res) => {
    res.json({
        state: connectionState,
        phoneConfig: getSafePhoneConfig(),
        telemetry: telemetryCache,
        lastTelemetryTime,
        mode: currentMode,
        quality: streamQuality
    });
});

app.get('/api/location', requireTrustedBrowser, (req, res) => {
    res.json(locationCache || { success: false, error: 'No location ping recorded yet' });
});

app.post('/api/config', requireTrustedBrowser, (req, res) => {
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

app.get('/api/setup/qr.svg', requireTrustedBrowser, async (req, res) => {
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
app.get(['/api/cloudflare-info', '/api/tunnel-info', '/api/webrtc-info'], requireTrustedBrowser, (req, res) => {
    res.json({
        pairingPin: phoneConfig.pairingPin,
        deviceToken: phoneConfig.deviceToken,
        fps: 30,
        pcName: os.hostname(),
        tunnelUrl: activeTunnelUrl,
        isConnected: !!(activePhoneWs && activePhoneWs.readyState === WebSocket.OPEN)
    });
});

app.post(['/api/tunnel-reset-token', '/api/cloudflare-reset-token', '/api/webrtc-reset-token'], requireTrustedBrowser, (req, res) => {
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
        rtt: getActivePhoneRtt(),
        avgRtt: getActivePhoneAvgRtt(),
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
app.get('/api/setup/state', requireTrustedBrowser, (req, res) => {
    const canSeeSecrets = isLocalRequest(req) || (req.headers['x-device-token'] && phoneConfig.deviceToken && req.headers['x-device-token'].trim() === phoneConfig.deviceToken.trim());
    res.json({
        success: true,
        ...buildSetupStateSnapshot(canSeeSecrets)
    });
});

app.post('/api/setup/configure', requireTrustedBrowser, (req, res) => {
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
    if (typeof body.dashboardPassword === 'string' && body.dashboardPassword.trim()) {
        phoneConfig.dashboardPassword = body.dashboardPassword.trim().slice(0, 128);
        if (!getValidTrustRecord(req)) {
            issueTrustedBrowserCookie(req, res);
        }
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
    broadcastToBrowsers({
        type: 'status_change',
        state: connectionState,
        rtt: getActivePhoneRtt(),
        avgRtt: getActivePhoneAvgRtt(),
        phoneConfig: getSafePhoneConfig()
    });
    res.json({ success: true, setupState });
});

app.post('/api/setup/download-cloudflared', requireTrustedBrowser, async (req, res) => {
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
app.get('/api/download', requireTrustedBrowser, (req, res) => {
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

// Helper: Enumerate Host File Roots (Windows Drives A:\-Z:\ or POSIX Home + /)
function getWindowsDrives() {
    if (process.platform !== 'win32') {
        const posixRoots = [
            { name: 'Home Directory', path: os.homedir() },
            { name: 'Filesystem Root (/)', path: '/' }
        ];
        return posixRoots.filter(r => r.path && fs.existsSync(r.path)).map(r => {
            let totalBytes = 0;
            let freeBytes = 0;
            try {
                if (typeof fs.statfsSync === 'function') {
                    const stat = fs.statfsSync(r.path);
                    totalBytes = stat.blocks * stat.bsize;
                    freeBytes = stat.bfree * stat.bsize;
                }
            } catch (_) {}
            return {
                name: r.name,
                path: r.path,
                isDirectory: true,
                isDrive: true,
                size: totalBytes,
                freeBytes,
                totalBytes,
                mtime: Date.now(),
                ext: ''
            };
        });
    }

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
    const isDrivePickerRequest = !reqPath || reqPath === 'root' || reqPath === '' || (process.platform === 'win32' && reqPath === '/');
    if (isDrivePickerRequest) {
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

// Launch / Open file directly on Host PC Desktop
app.post('/api/pc/open', requireDeviceAuth, (req, res) => {
    const filePath = req.query.path || (req.body && req.body.path);
    if (!filePath || !fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'File not found' });
    }
    try {
        if (process.platform === 'win32') {
            child_process.exec(`start "" "${String(filePath).replace(/"/g, '')}"`);
        } else if (process.platform === 'darwin') {
            child_process.spawn('open', [filePath], { detached: true, stdio: 'ignore' }).unref();
        } else {
            child_process.spawn('xdg-open', [filePath], { detached: true, stdio: 'ignore' }).unref();
        }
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
    if (process.platform === 'win32') {
        child_process.exec('tasklist /NH', (err, stdout) => {
            if (!err && stdout) {
                const lines = stdout.trim().split('\n').filter(l => l.trim().length > 0);
                processCountCache = lines.length;
            }
        });
    } else if (process.platform === 'linux') {
        fs.readdir('/proc', (err, entries) => {
            if (!err && Array.isArray(entries)) {
                processCountCache = entries.filter(name => /^\d+$/.test(name)).length;
            }
        });
    } else {
        child_process.exec('ps -eo pid=', (err, stdout) => {
            if (!err && stdout) {
                processCountCache = stdout.trim().split('\n').filter(Boolean).length;
            }
        });
    }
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

    const isWin = process.platform === 'win32';
    const diskTarget = isWin ? 'C:\\' : '/';
    const diskName = isWin ? 'Local Disk (C:)' : 'Root (/)';
    const diskFsType = isWin ? 'NTFS' : (process.platform === 'darwin' ? 'APFS' : 'ext4 / POSIX');
    let diskInfo = {
        name: diskName,
        totalGB: '0',
        freeGB: '0',
        usedGB: '0',
        percent: 0,
        fsType: diskFsType
    };
    try {
        if (fs.statfsSync) {
            const s = fs.statfsSync(diskTarget);
            const totalBytes = s.blocks * s.bsize;
            const freeBytes = s.bfree * s.bsize;
            const usedBytes = totalBytes - freeBytes;
            diskInfo = {
                name: diskName,
                totalGB: (totalBytes / (1024 ** 3)).toFixed(1),
                freeGB: (freeBytes / (1024 ** 3)).toFixed(1),
                usedGB: (usedBytes / (1024 ** 3)).toFixed(1),
                percent: Math.round((usedBytes / totalBytes) * 100),
                fsType: diskFsType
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
                exe: process.platform === 'win32' ? (procName + '.exe') : procName,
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
    if (process.platform !== 'win32') {
        child_process.exec('ps -eo pid=,rss=,comm=', (pErr, pStdout) => {
            if (pErr || !pStdout) return callback([]);
            const lines = pStdout.trim().split('\n');
            const rawList = [];
            for (const line of lines) {
                const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
                if (match) {
                    const pid = parseInt(match[1], 10);
                    const memBytes = (parseInt(match[2], 10) || 0) * 1024;
                    const procName = path.basename(match[3].trim());
                    if (pid > 1) {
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
            callback(aggregateProcessList(rawList, icons));
        });
        return;
    }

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

const PROTECTED_PROCESSES = ['system', 'csrss.exe', 'winlogon.exe', 'services.exe', 'lsass.exe', 'node.exe', 'node', 'systemd', 'init', 'launchd'];

function killProcessSafely(pid, exe, callback) {
    const lowerExe = (exe || '').toLowerCase();
    const baseExe = lowerExe.replace(/\.exe$/i, '');
    if (exe && (PROTECTED_PROCESSES.includes(lowerExe) || PROTECTED_PROCESSES.includes(baseExe))) {
        return callback({ success: false, pid, error: 'Cannot terminate protected system process.' });
    }
    if (process.platform !== 'win32') {
        if (!Number.isInteger(pid) || pid <= 1) {
            return callback({ success: false, pid, error: 'Invalid target PID' });
        }
        try {
            process.kill(pid, 'SIGKILL');
            return callback({ success: true, pid, message: `Terminated PID ${pid}` });
        } catch (err) {
            return callback({ success: false, pid, error: err.message });
        }
    }
    const killCmd = (exe && !PROTECTED_PROCESSES.includes(lowerExe))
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
    syncLanBeaconLoop();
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

function gracefulShutdown(signalName) {
    if (isShuttingDown) {
        process.exit(130);
        return;
    }
    isShuttingDown = true;
    console.log(`[PC] Gracefully shutting down Integ®ate-RP Server (${signalName || 'SIGNAL'})...`);

    const forceExitTimer = setTimeout(() => process.exit(0), 350);
    if (forceExitTimer.unref) forceExitTimer.unref();

    try { stopUdpBeacon(); } catch (_) {}
    if (tunnelHealthWatchdogTimer) { try { clearInterval(tunnelHealthWatchdogTimer); } catch (_) {} tunnelHealthWatchdogTimer = null; }
    if (adbReverseTimer) { try { clearInterval(adbReverseTimer); } catch (_) {} adbReverseTimer = null; }
    if (tunnelHeartbeatTimer) { try { clearInterval(tunnelHeartbeatTimer); } catch (_) {} tunnelHeartbeatTimer = null; }
    if (wsKeepaliveTimer) { try { clearInterval(wsKeepaliveTimer); } catch (_) {} wsKeepaliveTimer = null; }
    if (fleetRttMonitorTimer) { try { clearInterval(fleetRttMonitorTimer); } catch (_) {} fleetRttMonitorTimer = null; }

    try { if (activeMkvWriter) stopServerRecording(); } catch (_) {}
    try { if (activeWavWriter) stopServerMicRecording(); } catch (_) {}
    try { if (activeCameraMkvWriter) stopServerCameraRecording(); } catch (_) {}

    try {
        publishToFirebase({ type: "session_closed", pairingPin: phoneConfig.pairingPin, updatedAt: Date.now() });
    } catch (_) {}
    try {
        broadcastToPhoneRemote({ type: 'session_close', reason: 'server_shutdown' });
    } catch (_) {}

    try {
        for (const client of wssPhone.clients) {
            try { client.close(1000, 'Server shutting down'); } catch (_) {}
        }
        wssPhone.close(() => {});
    } catch (_) {}
    try {
        for (const client of wssBrowser.clients) {
            try { client.close(1000, 'Server shutting down'); } catch (_) {}
        }
        wssBrowser.close(() => {});
    } catch (_) {}
    activePhoneWs = null;

    try { stopCloudflareTunnel(); } catch (_) {}
    try {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(() => {});
    } catch (_) {}

    setTimeout(() => process.exit(0), 100);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGBREAK', () => gracefulShutdown('SIGBREAK'));

process.on('exit', () => {
    try { stopCloudflareTunnel(); } catch (_) {}
});
