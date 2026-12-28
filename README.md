<div align="center">

<a href="#visual-showcase">
  <img src="docs/assets/hero-banner.png" width="100%" alt="Integ®ate-RP — Unidirectional PC-to-Android Command Center" />
</a>

<br />

<h3>Unidirectional PC-to-Android Command Center</h3>

<p>
  Control, mirror, explore, automate, and communicate with your Android fleet directly from any browser over
  <strong>USB ADB</strong>, <strong>Wi-Fi LAN</strong>, <strong>Tailscale / WireGuard</strong>, or <strong>Cloudflare Tunnels</strong>.
</p>

<!-- Status & Download Badges (Obsidian Slate + Bronze + Warm Amber + Lavender palette) -->
<p>
  <a href="https://github.com/anonymousagyat/IntegRate-RP/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/anonymousagyat/IntegRate-RP/ci.yml?branch=main&style=for-the-badge&logo=githubactions&logoColor=white&label=CI&labelColor=090A0E&color=10B981" alt="CI Status" />
  </a>
  <a href="https://github.com/anonymousagyat/IntegRate-RP/releases/latest">
    <img src="https://img.shields.io/github/v/release/anonymousagyat/IntegRate-RP?style=for-the-badge&logo=github&logoColor=F59E0B&label=Release&labelColor=090A0E&color=C88A58" alt="Latest Release" />
  </a>
  <a href="https://github.com/anonymousagyat/IntegRate-RP/releases/download/v2.2.0/IntegRate-RP-Android-v2.2.0.apk">
    <img src="https://img.shields.io/badge/Android_APK-v2.2.0-F59E0B?style=for-the-badge&logo=android&logoColor=F59E0B&labelColor=090A0E" alt="Download Android APK" />
  </a>
  <a href="https://github.com/anonymousagyat/IntegRate-RP/releases/download/v2.2.0/IntegRate-RP-PC-Controller-v2.2.0.zip">
    <img src="https://img.shields.io/badge/PC_Gateway-v2.2.0_ZIP-C4B5FD?style=for-the-badge&logo=nodedotjs&logoColor=C4B5FD&labelColor=090A0E" alt="Download PC Controller" />
  </a>
  <br />
  <img src="https://img.shields.io/badge/Node.js-20%2B%20%C2%B7%20Express-334155?style=for-the-badge&logo=nodedotjs&logoColor=white&labelColor=090A0E" alt="Node.js 20+" />
  <img src="https://img.shields.io/badge/Android-SDK%2026%2B%20%C2%B7%20Kotlin-334155?style=for-the-badge&logo=kotlin&logoColor=C4B5FD&labelColor=090A0E" alt="Android SDK 26+ Kotlin" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-94A3B8?style=for-the-badge&labelColor=090A0E" alt="MIT License" />
  </a>
</p>

<!-- Quick Section Navigation -->
<p>
  <a href="#visual-showcase"><strong>Visual Showcase</strong></a> &nbsp;·&nbsp;
  <a href="#downloads"><strong>Downloads</strong></a> &nbsp;·&nbsp;
  <a href="#quick-start"><strong>Quick Start</strong></a> &nbsp;·&nbsp;
  <a href="docs/SETUP_GUIDE.md"><strong>Full Setup Guide</strong></a> &nbsp;·&nbsp;
  <a href="#architecture--network-engines"><strong>6 Network Engines</strong></a> &nbsp;·&nbsp;
  <a href="#core-capabilities"><strong>Capabilities</strong></a> &nbsp;·&nbsp;
  <a href="#technical-reference"><strong>Self-Hosting & Docs</strong></a>
</p>

</div>

---

> [!IMPORTANT]
> **Strictly Unidirectional Architecture (`PC → Android`)**
> Your **PC** runs the full gateway and web console on port `2018` (`pc-controller/server.js`) — owning live frame rendering, server-side `.mkv`/`.wav` recording, file exploration, and fleet access control. Your **Android device** runs a lean background companion service on port `2019` (`com.integrate.app`) with zero bloated PC-monitoring UI on the phone.

---

> [!NOTE]
> **First-Run Pairing & Optional Dashboard Password:** On first launch, the PC Setup Wizard opens automatically without requiring a password until you configure `RP_DASHBOARD_PASSWORD` (env) or `dashboardPassword` in `pc-controller/config.json`. Your Android APK connects automatically using the matching **6-digit PIN** and **Firebase Host** (or Direct URL / Worker Host) baked in via **GitHub Actions → Build Custom APK** (or `android-app/app/src/main/res/values/strings.xml`). See the complete step-by-step **[Networking Config & Custom APK Build Guide](docs/SETUP_GUIDE.md)**.

## Visual Showcase

On first launch, `server.js` automatically opens an interactive **3-Step Setup Wizard** in your browser — no hardcoded credentials, manual config editing, or baked-in endpoints required.

<div align="center">
  <img src="docs/assets/console-overview.png" width="94%" alt="Integ®ate-RP Obsidian Web Console Overview" />
  <p><sub><strong>Obsidian Web Console</strong> — Personalized operator greeting, live battery/network telemetry slots, quick-launch workspaces, and hardware-identity Fleet Roster.</sub></p>
</div>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/setup-networks.png" width="100%" alt="Setup Wizard Step 2 — 6 Network & Tunnel Engines" />
      <p><sub><strong>Step 2 · Choose How to Connect</strong><br/>Pick Cloudflare Tunnel (internet), Same Wi-Fi (PIN only), or Custom (your own tunnel URL or IP).</sub></p>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/setup-qr.png" width="100%" alt="Setup Wizard Step 3 — Scannable Pairing QR & JSON" />
      <p><sub><strong>Step 3 · Instant Phone Pairing</strong><br/>Generates your scannable SVG QR payload, 6-digit Pairing PIN, and 1-click copyable Android Setup JSON.</sub></p>
    </td>
  </tr>
</table>

---

## Core Capabilities

| Workspace | What You Can Do |
| :--- | :--- |
| **Screen Mirror & Touch** | Real-time phone display stream with direct mouse click/swipe injection, device wakeup, blackout privacy shield, and server-side MKV capture (`mkv-writer.js`) |
| **Macro Studio** | Record touch/swipe/navigation sequences, persist macros on-device (`MacroStoreManager.kt`), and trigger instant replay (`Home`, `Back`, `Recents`, `Wake`) |
| **Windows 11 File Explorer** | Browse Android storage with breadcrumb navigation, drag-and-drop uploads, HTTP range media streaming, previews, and remote APK installation |
| **Camera Monitor** | Live front/back lens preview, optical/digital zoom controls, torch toggle, snapshot capture, and server-side MKV video recording |
| **Two-Way Audio & Intercom** | Push-to-talk from PC browser to phone speaker plus live phone microphone monitoring with local PCM/WAV recording (`wav-writer.js`) |
| **Comms, Notifications & Safety** | Live Android notification feed, SMS inbox/composer, contact lookup, dialer dispatch, GPS location request, and remote siren alert |
| **Device Fleet Security** | Multi-device roster (`Device Fleet`) with per-device right-click **Remove** and persistent hardware-identity **Block / Unblock** enforcement |

---

## Downloads

Prebuilt artifacts are published on [GitHub Releases](https://github.com/anonymousagyat/IntegRate-RP/releases/latest) — ready to run without setting up Android Studio.

| Component | Artifact | Target Requirements |
| :--- | :--- | :--- |
| **Android Companion App** | [`IntegRate-RP-Android-v2.2.0.apk`](https://github.com/anonymousagyat/IntegRate-RP/releases/download/v2.2.0/IntegRate-RP-Android-v2.2.0.apk) | Android 8.0+ (`minSdk 26`, Kotlin, `com.integrate.app`) |
| **PC Controller Gateway** | [`IntegRate-RP-PC-Controller-v2.2.0.zip`](https://github.com/anonymousagyat/IntegRate-RP/releases/download/v2.2.0/IntegRate-RP-PC-Controller-v2.2.0.zip) | Node.js 20 LTS+ (Windows `run.bat`, macOS, Linux) |

---

## Quick Start

### 1. Launch the PC Gateway
Clone this repository or extract `IntegRate-RP-PC-Controller-v2.2.0.zip`:

```powershell
cd pc-controller
npm install
node server.js
```

> [!TIP]
> On Windows, you can simply double-click [`run.bat`](run.bat) in the project root — it verifies Node.js, installs `pc-controller` dependencies automatically if needed, opens `http://localhost:2018`, and starts the gateway.

Complete the browser **Setup Wizard**:
1. Enter your **Display Name** and review or randomize your **6-Digit Pairing PIN**.
2. Choose how to connect:
   - **Cloudflare Tunnel**: Click **Download** once if needed — works anywhere on 4G/5G.
   - **Same Wi-Fi**: Pick your PC's Wi-Fi IP — phone finds it automatically using just the 6-digit PIN.
   - **Custom**: Paste your own tunnel URL or IP (forward your tunnel app to port `2018` on this PC).
3. Copy the **Setup Config** JSON (or note the URL and 6-digit PIN).

### 2. Build & Install the Android App
1. On your private GitHub copy, open **Actions → Build Custom APK → Run workflow ▾**.
2. Enter the **exact same 6-digit Pairing PIN** and your **Firebase Host** (plus optional app name, Worker host, or Direct URL), then download **`IntegRate-RP-Custom-APK`** (~2–3 minutes). *(Local builders can fill `android-app/app/src/main/res/values/strings.xml` and run `./gradlew assembleDebug`.)*
3. Install the APK on your phone, open **Integrate-RP**, and tap **GRANT ALL PERMISSIONS** — it connects to your PC automatically.

---

## Architecture & Network Engines

```mermaid
flowchart LR
    Browser["PC Web Console\n(http://localhost:2018)"] <-->|WebSocket /ws-browser| Server["PC Gateway\n(pc-controller/server.js)"]
    Server <-->|ADB Reverse <1ms| Phone["Android Companion\n(com.integrate.app :2019)"]
    Server <-->|Wi-Fi LAN + UDP :2020| Phone
    Server <-->|Tailscale / WireGuard 100.x| Phone
    Server <-->|Cloudflare Quick / Named Tunnel| Phone
    Server <-.->|Optional BYO Worker / Firebase PIN Relay| Phone
```

| Transport Mode | Best For | Account Needed? | Latency & How It Connects |
| :--- | :--- | :--- | :--- |
| **USB Cable (ADB Reverse)** | Desk sessions with USB debugging | None | **`<1 ms`** · Tunes loopback over `adb reverse tcp:2018 tcp:2018` |
| **Local Wi-Fi / LAN** | Home or studio on the same subnet | None | **`<15 ms`** · Auto-discovered via UDP broadcast beacon on port `2020` |
| **Cloudflare Quick Tunnel** | Zero-config remote access over 4G/5G | None | Instant `*.trycloudflare.com` HTTPS/WSS tunnel managed by `server.js` |
| **Tailscale / Mesh VPN** | Always-on private static IP anywhere | Tailscale (Free) | Auto-detects PC `100.x` interface or MagicDNS hostname |
| **Cloudflare Named Tunnel** | Permanent custom domain endpoint | Cloudflare + Domain | Persistent route powered by `cloudflared tunnel run --token` |
| **Custom URL / 3rd-Party** | `ngrok`, `bore`, `localtunnel`, DDNS | Varies | Routes phone connections through any user-supplied `https://` or `wss://` URL |

---

## Technical Reference

<details>
<summary><strong>🔧 Self-Hosting Optional WAN PIN Auto-Discovery (Cloudflare Worker + Firebase)</strong></summary>

Cloudflare Quick Tunnels assign a fresh `*.trycloudflare.com` hostname whenever `server.js` restarts. If you want your Android phone to resolve the latest tunnel automatically using **only your 6-digit PIN** (without re-pasting Setup JSON):

1. Deploy [`pc-controller/tools/cloudflare-worker-broker.js`](pc-controller/tools/cloudflare-worker-broker.js) to your own free Cloudflare Workers account (`wrangler deploy`).
2. *(Optional)* Attach your own Firebase Realtime Database URL to the Worker (`FIREBASE_URL` environment variable/secret).
3. Enter your Worker hostname and/or Firebase host in **Setup Wizard → Cloudflare Quick Tunnel → Optional Matchmaker** (or **Settings**). The PC embeds those matchmaker hosts into generated Setup JSON payloads for your devices.

</details>

<details>
<summary><strong>📂 Repository Structure & Key Modules</strong></summary>

```text
IntegRate-RP/
├── .github/
│   ├── workflows/ci.yml                  # Node syntax verification & Android Gradle APK CI build
│   ├── ISSUE_TEMPLATE/                   # Structured bug report & feature request forms
│   └── PULL_REQUEST_TEMPLATE.md          # Contributor checklist
├── docs/assets/                          # Showcase banner & sanitized First-Run / Console screenshots
├── pc-controller/                        # Node.js Express + WebSocket PC Gateway (:2018)
│   ├── server.js                         # Core gateway, ADB/UDP/Cloudflare engines, fleet security & setup APIs
│   ├── mkv-writer.js                     # Direct server-side Matroska (.mkv) screen/camera writer
│   ├── wav-writer.js                     # Direct server-side PCM/WAV microphone recorder
│   ├── config.example.json               # Blank template config (live config.json is auto-created & gitignored)
│   ├── public/                           # Web console (index, viewer, explorer, camera, portal, setup-wizard.js)
│   └── tools/cloudflare-worker-broker.js # Self-hostable Cloudflare Worker PIN discovery broker
├── android-app/                          # Native Android Companion (Kotlin, minSdk 26, targetSdk 35)
│   ├── app/src/main/java/com/integrate/app/
│   │   ├── MainActivity.kt               # Standalone entry activity
│   │   ├── IntegratePermissionsActivity.kt # 10-permission checklist screen
│   │   ├── IntegrateApplication.kt       # SDK initialization & optional strings.xml pairing defaults
│   │   └── UnifiedAccessibilityService.kt # Combined accessibility service
│   ├── integrate-core/                   # Headless drop-in backend SDK library
│   │   └── src/main/java/com/integrate/core/
│   │       ├── TailConnectService.kt     # Persistent foreground host service & command dispatch
│   │       ├── TestcnnctManager.kt       # Multi-transport WebSocket, LAN UDP & relay client
│   │       ├── PcRemoteClient.kt         # Pairing, Setup JSON parsing & session state
│   │       ├── RemoteAccessibilityService.kt # Gesture, tap, swipe, wakeup & macro replay
│   │       ├── CameraStreamManager.kt    # Camera2 lens streaming & flash control
│   │       ├── AudioIntercomManager.kt   # Bidirectional PCM audio & mic capture
│   │       └── FileServerManager.kt      # Storage indexing, upload/download & APK handoff
│   └── gradlew / gradlew.bat             # Gradle wrapper
├── CONTRIBUTING.md                       # Contribution & zero-PII standards
├── SECURITY.md                           # Hardening practices & responsible disclosure
├── run.bat                               # Windows 1-click installer & launcher
└── LICENSE                               # MIT License
```

</details>

<details>
<summary><strong>🔌 Port Allocation & Security Boundaries</strong></summary>

| Port | Protocol | Purpose |
| :--- | :--- | :--- |
| **`2018`** | HTTP / WS | PC Web Console, REST APIs, and Phone Tunnel Endpoint (`/ws-phone`) |
| **`2019`** | HTTP / WS | Android Companion Local Listener |
| **`2020`** | UDP | LAN Fast-Path Discovery Beacon (`TESTCNNCT_HELLO:<PIN>`) |

- Sensitive setup routes (`/api/setup/configure`, `/api/setup/qr.svg`, `/api/setup/download-cloudflared`) are restricted to localhost loopback or authenticated device tokens — see [`SECURITY.md`](SECURITY.md) for deployment hardening.

</details>

<details>
<summary><strong>🛠️ Building the Android Companion (No Android Studio Needed)</strong></summary>

#### Option 1 — Cloud Build on GitHub (Zero Installs, ~3 Minutes)
1. Go to `https://github.com/new/import`, paste this repo URL, pick **Private** *(keeps your APK & Broker URLs private)*, and click **Begin import**.
2. *(Optional logo)* On the main **Code** page, click **Add file → Upload files**, upload your square image named **`logo.png`** *(or any `logo.<ext>` image file)* right next to `README.md`, and click **Commit changes**.
3. Open the **Actions** tab → click **`I understand my workflows, go ahead and enable them`** *(first time only)*.
4. On the left sidebar, click **`Build Custom APK`** → click **`Run workflow ▾`** on the right and fill in:
   - **App Name** *(optional, defaults to `Integrate-RP`)*
   - **Package Name** *(optional, e.g. `com.myname.rp`)*
   - **Pairing PIN** *(6 digits — must match your PC dashboard)*
   - **Broker URL 1** *(Firebase RTDB host, without `https://`)*
   - **Broker URL 2** *(optional Cloudflare Worker host, without `https://`)*
   - **Direct URL / IP**, **Logo Image URL**, and **ZIP Password** *(all optional)*
   *(Power users can store these in **Settings → Secrets → Actions** instead: `APP_NAME`, `PACKAGE_NAME`, `PAIRING_PIN`, `FIREBASE_DB_HOST`, `SIGNAL_HOST`, `DIRECT_URL`, `APP_ICON_URL`, `ZIP_PASSWORD`.)*
5. Wait ~2–3 minutes for the green checkmark → scroll to **Artifacts** → download **`IntegRate-RP-Custom-APK`** *(auto-deleted after 24 hours)*.

#### Option 2 — Build Locally from Source
Requires **JDK 17** and Android SDK Platform `35`:

```powershell
cd android-app
.\gradlew.bat assembleDebug    # Linux / macOS: ./gradlew assembleDebug
```

Output artifact: `android-app/app/build/outputs/apk/debug/app-debug.apk`

</details>

---

<div align="center">
  <p>
    Built under the <a href="LICENSE"><strong>MIT License</strong></a> ·
    Read <a href="CONTRIBUTING.md"><strong>Contributing Guide</strong></a> ·
    Review <a href="SECURITY.md"><strong>Security Policy</strong></a> ·
    <a href="https://github.com/anonymousagyat/IntegRate-RP/issues/new/choose"><strong>Report Issue / Request Feature</strong></a>
  </p>
</div>
