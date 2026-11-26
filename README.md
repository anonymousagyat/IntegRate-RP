# Integ®ate-RP (Connect-UniDirectional)

Autonomous, unidirectional **PC-controls-Android** companion console over local Wi-Fi, USB ADB, Tailscale/VPN, Cloudflare Tunnels, or custom reverse tunnels.

---

## Key Features

* **Unidirectional Control (PC → Android)**:
  * Web console on `http://localhost:2018` featuring live screen mirroring, remote touch/swipe injection, macro automation, remote camera monitor, two-way intercom audio, notification sync, SMS/call relay, and a Windows 11 style Phone File Explorer.
* **First-Run Interactive Setup Wizard**:
  * On first launch (`node server.js` or `run.bat`), your browser automatically opens a guided setup modal to set your **Display Name**, **6-digit Pairing PIN**, and **Network / Tunnel Mode**, then generates a scannable **QR code** and copyable Setup Config for your Android phone.
* **Multi-Network Transport Options**:
  1. **Cloudflare Quick Tunnel** (`*.trycloudflare.com`) — Zero-account public HTTPS/WSS tunnel (with 1-click binary download inside Setup Wizard).
  2. **Tailscale / WireGuard / ZeroTier VPN** — Private static mesh IP (`100.x.y.z` / MagicDNS) auto-detected by `server.js`.
  3. **Local Wi-Fi / LAN Only** — `<15ms` direct WebSocket + UDP beacon on port `2020`. No internet or external accounts required.
  4. **Cloudflare Named Tunnel** — Permanent custom domain via Cloudflare Zero Trust tunnel token.
  5. **Custom Public URL** — Use `ngrok`, `Bore`, `localtunnel`, `Tailscale Funnel`, `frp`, `SSH -R`, or router port-forwarding.
  6. **USB Cable Only (ADB Reverse)** — `<1ms` loopback (`127.0.0.1:2018`) via `adb reverse tcp:2018 tcp:2018`.
  7. **Optional Self-Hosted Matchmaker Relay** — Deploy `pc-controller/tools/cloudflare-worker-broker.js` and/or Firebase RTDB if you want automatic 6-digit PIN resolution across changing Quick Tunnel URLs.

---

## Quick Start

### 1. Run the PC Controller
```powershell
cd pc-controller
npm install
node server.js
```
*(Or double-click `run.bat` on Windows).*

When starting fresh (`pc-controller/config.json` absent or `setupCompleted: false`), your default browser automatically opens `http://localhost:2018` with the **Setup Wizard**:
1. Enter your **Display Name** and review or randomize your **6-digit Pairing PIN**.
2. Choose your **Network Mode** (Cloudflare Quick Tunnel, Tailscale, LAN Only, Named Tunnel, Custom URL, or USB ADB).
3. Scan the QR code or copy the JSON Setup Config on **Step 3**.

### 2. Build & Install the Android Companion (`com.integrate.app`)
```powershell
cd android-app
.\gradlew.bat assembleDebug
```
Output APK: `android-app/app/build/outputs/apk/debug/app-debug.apk`

Inside the Android app:
1. Grant the required companion permissions on the Permissions screen.
2. Tap **PAIR PC & NETWORK SETTINGS** → **Pair / Change PIN**.
3. Either enter your **6-digit PIN** (for LAN / USB / configured Worker+Firebase relay) or expand **Connect via URL, Tailscale, or Setup JSON** and paste your Tailscale/Tunnel URL or Setup JSON copied from the PC Setup Wizard.

---

## Self-Hosting Optional Matchmaker Relay (6-Digit PIN WAN Auto-Discovery)
If you use **Cloudflare Quick Tunnel** (whose random `trycloudflare.com` hostname changes on restart) and want your phone to reconnect by **6-digit PIN alone** without re-pasting a URL:
1. Deploy [`pc-controller/tools/cloudflare-worker-broker.js`](pc-controller/tools/cloudflare-worker-broker.js) to your own Cloudflare Workers account (`wrangler deploy`), optionally setting Worker env var `FIREBASE_URL`.
2. (Optional) Create a Firebase Realtime Database in your own Firebase project.
3. Paste your Worker hostname and/or Firebase RTDB hostname in the PC Setup Wizard → **Cloudflare Quick Tunnel** → **Optional Matchmaker** drawer, and include them when copying the Setup Config to Android.

---

## Port Allocation Matrix

| Service | Port | Description |
| :--- | :--- | :--- |
| **PC Web Controller** | `2018` | Express HTTP/UI & WebSocket Console (`ws://.../ws-phone`) |
| **Phone Companion Daemon** | `2019` | Android Ktor Background Listener |
| **LAN Fast-Path Beacon** | `2020` | UDP Discovery Beacon (`TESTCNNCT_HELLO:<PIN>`) |
