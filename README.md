<div align="center">

<img src="pc-controller/public/logo.png" width="92" alt="Integ®ate-RP Logo" />

# Integ®ate-RP

**Unidirectional PC-to-Android Command Center** — control, mirror, explore, automate, and communicate with your Android devices from any browser over **USB, Wi-Fi LAN, Tailscale VPN, or Cloudflare Tunnels**.

[![Version](https://img.shields.io/badge/Version-v2.1.0-F59E0B?style=flat-square)](https://github.com/anonymousagyat/IntegRate-RP/releases)
[![Releases](https://img.shields.io/github/v/release/anonymousagyat/IntegRate-RP?style=flat-square&color=C4B5FD)](https://github.com/anonymousagyat/IntegRate-RP/releases/latest)
[![Node.js](https://img.shields.io/badge/Server-Node.js%20%2B%20Express-F59E0B?style=flat-square)](#quick-start)
[![Android](https://img.shields.io/badge/Android-SDK%2026%2B%20(Kotlin)-C4B5FD?style=flat-square)](#2-install-the-android-companion-app)
[![License](https://img.shields.io/badge/License-MIT-94A3B8?style=flat-square)](LICENSE)

</div>

---

## Overview

**Integ®ate-RP** (`com.integrate.app`) is a strictly **unidirectional** (`PC → Phone`) companion platform:
- Your **PC runs the gateway & web console** on port `2018` (`pc-controller/server.js`), handling screen rendering, media recording, file transfers, macros, and fleet management.
- Your **Android device runs a lightweight, zero-drain companion service** on port `2019` (`android-app/`) without any heavy PC-monitoring dashboard UI on the phone.

On first launch, `server.js` automatically opens an interactive **First-Run Setup Wizard** in your browser to customize your operator name, generate a pairing PIN, select your network/tunnel transport, and generate a pairing QR & config payload.

---

## Core Capabilities

| Workspace | Capabilities |
| :--- | :--- |
| **Screen & Touch** | Real-time screen mirroring, direct click/swipe injection, blackout privacy mode, MKV desktop recording |
| **Macro Studio** | Record, save on-device, and replay multi-step touch/swipe/navigation macros (`Home`, `Back`, `Recents`, `Wake`) |
| **File Explorer** | Windows 11-style phone storage browser with upload, download, range-streaming, preview, and remote APK install |
| **Camera Monitor** | Front/back live lens preview, zoom, torch toggle, snapshot capture, and MKV camera recording |
| **Audio & Intercom** | Two-way PC push-to-talk audio and live phone microphone listening with WAV capture |
| **Notifications, SMS & Dialer** | Live Android notification mirror, SMS history/composer, contact search, call dispatch, GPS locate & siren |
| **Device Fleet Security** | Persistent multi-device roster with right-click **Remove** and hardware-identity **Block / Unblock** |

---

## Architecture & Network Modes

```mermaid
flowchart LR
    Browser["PC Web Console\n(localhost:2018)"] <-->|WebSocket /ws-browser| Server["PC Gateway\n(pc-controller/server.js)"]
    Server <-->|ADB Reverse <1ms| Phone["Android Companion\n(com.integrate.app :2019)"]
    Server <-->|Wi-Fi LAN + UDP :2020| Phone
    Server <-->|Tailscale / WireGuard 100.x| Phone
    Server <-->|Cloudflare Quick / Named Tunnel| Phone
    Server <-.->|Optional Worker / Firebase PIN Relay| Phone
```

| Mode | Best For | Account Needed? | Latency / Notes |
| :--- | :--- | :--- | :--- |
| **USB Cable (ADB Reverse)** | Desk use with USB debugging | None | `<1 ms` loopback via `127.0.0.1:2018` |
| **Local Wi-Fi / LAN** | Home/office on same subnet | None | `<15 ms` auto-discovered via UDP beacon (`2020`) |
| **Cloudflare Quick Tunnel** | Instant remote access across CGNAT/4G/5G | None | Built-in 1-click `cloudflared` downloader (`*.trycloudflare.com`) |
| **Tailscale / Mesh VPN** | Always-on private static IP anywhere | Tailscale (Free) | Auto-detects PC `100.x` interface or MagicDNS |
| **Cloudflare Named Tunnel** | Permanent fixed custom domain | Cloudflare + Domain | Stable URL via `cloudflared tunnel run --token` |
| **Custom URL / 3rd-Party** | `ngrok`, `Bore`, `localtunnel`, DDNS | Varies | Paste any `https://` or `wss://` endpoint |

---

## Repository Structure

```text
Connect-UniDirectional/
├── pc-controller/                # Node.js Express + WebSocket PC Gateway (:2018)
│   ├── server.js                 # Core gateway, ADB/UDP/Cloudflare engines, fleet security & setup APIs
│   ├── public/                   # Web console (index.html, viewer, explorer, camera, setup-wizard.js, portal)
│   ├── tools/                    # Self-hostable Cloudflare Worker relay (cloudflare-worker-broker.js)
│   ├── config.example.json       # Sample controller config (actual config.json is auto-created & gitignored)
│   ├── mkv-writer.js             # Direct server-side MKV screen/camera recording writer
│   └── wav-writer.js             # Direct server-side PCM/WAV microphone recording writer
├── android-app/                  # Native Android companion project (Kotlin + Ktor, package: com.integrate.app)
│   ├── app/src/main/java/com/integrate/app/
│   │   ├── MainActivity.kt       # Permissions hub & companion launcher
│   │   ├── SettingsActivity.kt   # Pairing dialog (PIN, Direct URL, Tailscale IP, Setup JSON clipboard)
│   │   ├── TailConnectService.kt # Persistent foreground daemon & media/telemetry handlers
│   │   ├── TestcnnctManager.kt   # Dual-tier USB/LAN/VPN/WAN WebSocket transport
│   │   └── RemoteAccessibilityService.kt # Remote gesture/touch/wake injection
│   └── gradlew / gradlew.bat     # Gradle wrapper for building APK from source
├── run.bat                       # Windows 1-click dependency install + launcher
└── LICENSE                       # MIT License
```

---

## Quick Start

### 1. Run the PC Controller
Clone the repository (or download **`IntegRate-RP-PC-Controller-v2.1.0.zip`** from [GitHub Releases](https://github.com/anonymousagyat/IntegRate-RP/releases/latest)):

```powershell
cd pc-controller
npm install
node server.js
```
*(Or double-click `run.bat` on Windows.)*

On first startup, your browser automatically opens `http://localhost:2018` with the **Setup Wizard**:
1. Enter your **Display Name** and review or randomize your **6-digit Pairing PIN**.
2. Pick your **Network Mode** (`Cloudflare Quick Tunnel`, `Tailscale / VPN`, `Local LAN`, `Named Tunnel`, `Custom URL`, or `USB ADB`).
3. Keep Step 3 open — it displays your live endpoint URL, Pairing QR code, and copyable Setup JSON.

### 2. Install the Android Companion App
- **Option A — Prebuilt APK**: Download **`IntegRate-RP-Android-v2.1.0.apk`** from [GitHub Releases](https://github.com/anonymousagyat/IntegRate-RP/releases/latest) and install it on Android 8.0+ (API 26+).
- **Option B — Build from Source**:
  ```powershell
  cd android-app
  .\gradlew.bat assembleDebug
  ```
  Output APK: `android-app/app/build/outputs/apk/debug/app-debug.apk`

### 3. Pair Phone & PC
1. Open **Integ®ate-RP** on Android and grant the requested companion permissions.
2. Tap **PAIR PC & NETWORK SETTINGS** → **Pair / Change PIN**.
3. Either enter your **6-digit PIN** (USB ADB, same-subnet LAN, or BYO relay) or expand **Connect via URL, Tailscale, or Setup JSON** → tap **Paste Clipboard** with the Setup JSON copied from the PC wizard → tap **Connect**.

---

## Self-Hosting Optional WAN PIN Auto-Discovery
Cloudflare Quick Tunnels assign a new `*.trycloudflare.com` hostname each time `server.js` restarts. To reconnect automatically across restarts using just your 6-digit PIN:
1. Deploy [`pc-controller/tools/cloudflare-worker-broker.js`](pc-controller/tools/cloudflare-worker-broker.js) to your own free Cloudflare Workers account (`wrangler deploy`), optionally setting Worker secret/variable `FIREBASE_URL`.
2. *(Optional)* Create a Firebase Realtime Database project.
3. Paste your Worker / Firebase hostnames under **Setup Wizard → Cloudflare Quick Tunnel → Optional Matchmaker** (the PC automatically embeds them into your copyable Setup Config for Android).

---

## Port Reference

| Port | Protocol | Purpose |
| :--- | :--- | :--- |
| `2018` | HTTP / WS | PC Web Console, REST APIs, and Phone Tunnel Endpoint (`/ws-phone`) |
| `2019` | HTTP / WS | Android Companion Local Listener |
| `2020` | UDP | LAN Fast-Path Discovery Beacon (`TESTCNNCT_HELLO:<PIN>`) |
