# Complete Networking Config & Custom APK Build Guide

Follow these steps in order — **no Android Studio, no Java, and no coding required.**

---

## Before You Start (3 Free Things)
1. **Node.js 20+** installed on your PC (`https://nodejs.org`).
2. A **free GitHub account** (`https://github.com`).
3. A **free Google account** (for Firebase Realtime Database, if using auto-reconnect over 4G/5G).

---

## Part 1: Clone or Download the Repository

### Option A — Using Git
```bash
git clone https://github.com/anonymousagyat/IntegRate-RP.git
cd IntegRate-RP
```

### Option B — Download ZIP
1. Open `https://github.com/anonymousagyat/IntegRate-RP`.
2. Click **`<> Code`** → **`Download ZIP`** and extract it to a folder on your PC.

---

## Part 2: Make Your Own Private Copy on GitHub (For Custom APK Builds)

Use **Private** so only you can view your settings, upload your app logo, and download your compiled APK.

1. Open `https://github.com/new/import`.
2. Paste `https://github.com/anonymousagyat/IntegRate-RP` as the clone URL.
3. Choose any name (e.g. `my-rp-app`), select **`Private`**, and click **`Begin import`**.
4. *(Optional — Custom App Logo):*
   - Open your new private repo on the **`<> Code`** tab.
   - Click **`Add file`** → **`Upload files`**.
   - Upload a square image named **`logo.png`** *(or any `logo.<ext>` image file, e.g. `logo.jpg`, `logo.webp`)* directly into the top folder next to `README.md`.
   - Click **`Commit changes`**.

---

## Part 3: Networking Configuration Tutorial

### Step 3A — Set Up Firebase Relay (Recommended for 4G/5G Auto-Reconnect)

Free Cloudflare Tunnel URLs change whenever your PC restarts. Firebase acts as a tiny **sticky-note board** where your PC writes its latest tunnel URL under your 6-digit PIN so your phone always finds it automatically. *(Zero screen video, audio, SMS, or files ever pass through Firebase.)*

1. Go to `https://console.firebase.google.com` → **Create a project** → name it (e.g. `my-rp-relay`) → finish creating it.
2. Open **Build → Realtime Database** → **Create Database**.
3. Pick any region → choose **Start in test mode** → click **Enable**.
4. Copy **ONLY the hostname** (remove `https://` and any trailing `/` or `/pins/...`):
   - Wrong: `https://my-rp-relay-default-rtdb.firebaseio.com/`
   - Right: `my-rp-relay-default-rtdb.firebaseio.com`
5. Open the **Rules** tab next to *Data*, replace the rules so it does not expire after 30 days, and click **Publish**:
   ```json
   {
     "rules": {
       "pins": {
         "$pin": {
           ".read": true,
           ".write": true
         }
       }
     }
   }
   ```

> [!WARNING]
> `/pins/$pin` is accessible without a login token if someone knows both your Firebase hostname and your 6-digit PIN. Always use a random 6-digit PIN, keep `.read`/`.write` scoped inside `"$pin"` (not on root `"/"`), and set a dashboard password (`dashboardPassword` in `pc-controller/config.json` or `RP_DASHBOARD_PASSWORD`).

### Step 3B — Optional Backup Relay (Cloudflare Worker — `Broker URL 2`)
1. Go to `https://dash.cloudflare.com` → **Workers & Pages → Create → Create Worker → Deploy**.
2. Click **Edit code**, paste `pc-controller/tools/cloudflare-worker-broker.js`, and click **Deploy**.
3. Copy ONLY the hostname (no `https://`): e.g. `rp-relay.yourname.workers.dev`.
4. *(Optional)* Under **Settings → Variables**, set `FIREBASE_URL` (full `https://...` Firebase URL) and `DEFAULT_PIN` (your 6-digit PIN).

### Step 3C — Start the PC Controller & Run the Setup Wizard
1. **Windows:** Double-click `run.bat` in the repo root (installs dependencies on first run, opens `http://localhost:2018`, starts `server.js`).
   **Mac / Linux:**
   ```bash
   cd pc-controller
   npm install
   node server.js
   ```
   Then open `http://localhost:2018`.
2. Complete the 3-step Setup Wizard:
   - **`1. Profile`**: Enter your display name and review/randomize your **6-digit Pairing PIN**. **Save this exact PIN** — you will enter the same 6 digits when building the APK.
   - **`2. Network`**: Pick one of the 3 modes:
     - **`Cloudflare Tunnel`** *(Free • Works anywhere on 4G/5G)* — Click **`Download`** once if `cloudflared` is not installed yet (~55 MB).
     - **`Same Wi-Fi`** *(Local • Home router only)* — Pick your PC's real Wi-Fi IP (`192.168.1.x`). VirtualBox `192.168.56.*` adapters are automatically skipped, and UDP port `2020` broadcasts automatically while waiting for your phone.
     - **`Custom`** *(URL / IP)* — Paste your own tunnel URL (ngrok, Bore, DDNS, etc.) or IP; forward your tunnel app to port **`2018`** on this PC.
     - Under **`Recommended: Auto-reconnect relay`** *(shown for Cloudflare Tunnel and Custom)*, paste your **Firebase Host** (hostname only, no `https://`) and optional **Worker Host**.
     - Click **`Save & Pair →`**.
   - **`3. Pair Phone`**: Confirm your Endpoint URL and 6-digit PIN, then click **`Done — Enter Console`**.
3. *(Recommended)* Add `"dashboardPassword": "your-strong-password"` inside `pc-controller/config.json` and restart `run.bat` (or set `RP_DASHBOARD_PASSWORD`).

---

## Part 4: Build Your Custom Android APK on GitHub

1. Open your **Private** GitHub repo (Part 2) → click the **`Actions`** tab.
2. *(First time only)* If prompted, click **`I understand my workflows, go ahead and enable them`**.
3. Click **`Build Custom APK`** on the left sidebar.
4. Click **`Run workflow ▾`** on the right side and fill in the fields:

| # | Field | Required? | What to enter |
| :--- | :--- | :--- | :--- |
| 1 | **App Name** | Optional | Name shown under the app icon (blank = `Integrate-RP`). |
| 2 | **Package Name** | Optional | Unique ID such as `com.example.myrp` (blank = `com.integrate.app`). |
| 3 | **Pairing PIN** | **Yes** | **Exact same 6-digit PIN** configured in the PC Setup Wizard. |
| 4 | **Broker URL 1** | Yes *(for 4G/5G)* | Firebase RTDB hostname only (no `https://`, no `/pins/...json`). |
| 5 | **Broker URL 2** | Optional | Cloudflare Worker hostname only (no `https://`). |
| 6 | **Direct URL or IP** | Optional | Only if not using a broker (e.g. `https://your-tunnel.com` or `192.168.1.50`). |
| 7 | **Logo Image URL** | Optional | Direct PNG/JPG/WebP link — leave blank to use `logo.*` from Part 2 *(URL overrides `logo.*` if both exist)*. |
| 8 | **ZIP Password** | Optional | Locks the downloaded `.zip` artifact with a password. |

> [!TIP]
> Power users can store these permanently in **Settings → Secrets and variables → Actions** (`APP_NAME`, `PACKAGE_NAME`, `PAIRING_PIN`, `FIREBASE_DB_HOST`, `SIGNAL_HOST`, `DIRECT_URL`, `APP_ICON_URL`, `ZIP_PASSWORD`) and leave the form boxes blank — GitHub encrypts and masks them in logs.

5. Click the green **`Run workflow`** button.
6. Refresh after ~10 seconds, open the running job, and wait ~2–3 minutes for the **green checkmark**.
7. Scroll to **Artifacts** and download **`IntegRate-RP-Custom-APK`** *(auto-deletes after 24 hours; unzip to get `app-debug.apk`)*.

---

## Part 5: Install on Android & Auto-Connect

1. Copy `app-debug.apk` to your Android phone (Android 8.0+) and tap to install *(allow "Install unknown apps" if asked)*.
2. Open the app → tap **`GRANT ALL PERMISSIONS`** and allow all 10 permissions.
3. Wait a few seconds — the app connects automatically to your PC using the baked-in PIN and Firebase/Broker host and appears in `http://localhost:2018`.

---

## Quick Troubleshooting

| Problem | Fix |
| :--- | :--- |
| **`Build Custom APK` missing in Actions tab** | Re-import from `https://github.com/anonymousagyat/IntegRate-RP` as a fresh Private repo. |
| **Phone stays offline on 4G/5G** | Confirm: (1) PC and APK have the **exact same 6-digit PIN**, (2) Firebase Host has **no `https://`** or `/pins/...json`, (3) Firebase Rules allow `/pins/$pin` read/write (Test Mode expires after 30 days). |
| **Phone stays offline on Same Wi-Fi** | Keep both devices on the same router (not guest Wi-Fi), allow Node.js through Windows Firewall on TCP `2018` and UDP `2020`, and confirm the selected IP is your real Wi-Fi IP. |
| **QR code doesn't show on PC** | Open the dashboard from **`http://localhost:2018`** on the PC itself (`403` is returned on non-localhost IPs to protect your PIN). |
| **Custom logo didn't apply** | Place the file directly in the repo root next to `README.md` as `logo.<ext>` (e.g. `logo.png`), or confirm **Logo Image URL** is a direct image link. |
