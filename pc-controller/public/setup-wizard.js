/**
 * Integ®ate-RP — First-Run Setup Wizard & Multi-Network Configurator
 * Palette: Obsidian Slate + Warm Amber (#F59E0B) + Lavender (#C4B5FD)
 */
(function () {
    const MODE_META = {
        cloudflare_quick: {
            label: 'Cloudflare Quick Tunnel',
            short: 'Cloudflare WAN',
            badge: 'Zero Account • WAN',
            desc: 'Free temporary HTTPS/WSS URL (*.trycloudflare.com). Works across any Wi-Fi or 4G/5G without port forwarding.'
        },
        tailscale: {
            label: 'Tailscale / Mesh VPN',
            short: 'Tailscale VPN',
            badge: 'Private Static IP',
            desc: 'Direct encrypted WireGuard mesh IP (100.x.y.z) or MagicDNS hostname across any network. Zero public exposure.'
        },
        lan: {
            label: 'Local Wi-Fi / LAN Only',
            short: 'Local LAN',
            badge: '<15ms • Offline',
            desc: 'Same Wi-Fi router via direct LAN IP + UDP beacon (port 2020). Zero cloud traffic or external accounts.'
        },
        cloudflare_named: {
            label: 'Cloudflare Named Tunnel',
            short: 'CF Named Tunnel',
            badge: 'Permanent Domain',
            desc: 'Your own Cloudflare domain (e.g. https://rp.example.com) using a Cloudflared Tunnel Token. Never changes URL.'
        },
        custom_url: {
            label: 'Custom URL / 3rd-Party Tunnel',
            short: 'Custom Tunnel',
            badge: 'ngrok / Bore / DDNS',
            desc: 'Bring your own public endpoint (ngrok, Bore, localtunnel, Tailscale Funnel, SSH -R, or router port-forward).'
        },
        usb_adb: {
            label: 'USB Cable Only (ADB)',
            short: 'USB ADB (<1ms)',
            badge: 'Wired Loopback',
            desc: 'Zero wireless dependency. Connects via ADB reverse loopback (127.0.0.1:2018) over USB debugging cable.'
        }
    };

    let currentState = null;
    let activeStep = 0; // 0 = Profile, 1 = Network, 2 = Pair & QR
    let selectedMode = 'cloudflare_quick';
    let autoOpenedOnce = false;
    let isDownloadingCf = false;
    let isSavingSetup = false;

    function esc(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function getModeLabel(mode) {
        return (MODE_META[mode] && MODE_META[mode].label) || 'Cloudflare Quick Tunnel';
    }

    function getModeShortLabel(mode) {
        return (MODE_META[mode] && MODE_META[mode].short) || 'WAN Tunnel';
    }

    function computeInitials(name) {
        const clean = (name || '').trim();
        if (!clean) return 'U';
        const parts = clean.split(/\s+/).filter(Boolean);
        if (parts.length >= 2) {
            return (parts[0][0] + parts[1][0]).toUpperCase();
        }
        return clean.slice(0, 2).toUpperCase();
    }

    function notify(title, msg, kind) {
        if (typeof window.showToast === 'function') {
            window.showToast(title, msg, kind);
        }
    }

    function getSelectedModeUrlHint(state, mode) {
        const nets = (state && state.detectedNetwork) || { lan: [], tailscale: [], vpn: [] };
        if (mode === 'tailscale') {
            const ip = (document.getElementById('setupTailscaleHost')?.value || state?.tailscaleHost || nets.tailscale?.[0]?.ip || nets.vpn?.[0]?.ip || '').trim();
            return ip ? (/^https?:\/\//i.test(ip) ? ip : `http://${ip}:${state?.port || 2018}`) : '';
        }
        if (mode === 'lan') {
            const ip = (document.getElementById('setupLanIp')?.value || state?.lanIpOverride || nets.lan?.[0]?.ip || '').trim();
            return ip ? `http://${ip}:${state?.port || 2018}` : '';
        }
        if (mode === 'usb_adb') {
            return `http://127.0.0.1:${state?.port || 2018}`;
        }
        if (mode === 'cloudflare_named' || mode === 'custom_url') {
            return (document.getElementById('setupCustomUrl')?.value || state?.customPublicUrl || '').trim();
        }
        return state?.activeTunnelUrl || '';
    }

    function applyStateToDashboard(state) {
        if (!state) return;
        currentState = state;
        selectedMode = state.networkMode || 'cloudflare_quick';
        window.currentSetupState = state;
        if (state.pairingPin && state.pairingPin !== '******') {
            window.currentPairingPin = state.pairingPin;
        }

        const displayName = (state.ownerName || '').trim() || 'Operator';
        const avatarEl = document.getElementById('headerUserAvatar');
        const userNameEl = document.getElementById('headerUserName');
        const welcomeEl = document.getElementById('welcomeHeadingTitle');
        if (avatarEl) avatarEl.innerText = computeInitials(displayName);
        if (userNameEl) userNameEl.innerText = displayName;
        if (welcomeEl) {
            const firstName = (state.ownerName || '').trim().split(/\s+/)[0];
            welcomeEl.innerText = firstName ? `Welcome back, ${firstName}!` : 'Welcome to Integ®ate-RP';
        }

        const standbyPinEl = document.getElementById('overviewStandbyPin');
        if (standbyPinEl && state.pairingPin) standbyPinEl.innerText = state.pairingPin;
        const fleetStandbyPinEl = document.getElementById('fleetStandbyPin');
        if (fleetStandbyPinEl && state.pairingPin) fleetStandbyPinEl.innerText = state.pairingPin;

        const settingsNameInput = document.getElementById('settingsOwnerName');
        if (settingsNameInput && document.activeElement !== settingsNameInput) {
            settingsNameInput.value = state.ownerName || '';
        }
        const settingsTitleInput = document.getElementById('settingsControllerTitle');
        if (settingsTitleInput && document.activeElement !== settingsTitleInput) {
            settingsTitleInput.value = state.controllerTitle || 'Integ®ate-RP';
        }
        const settingsPinInput = document.getElementById('settingsPairingPin');
        if (settingsPinInput && document.activeElement !== settingsPinInput && state.pairingPin && state.pairingPin !== '******') {
            settingsPinInput.value = state.pairingPin;
        }
        const settingsNetSummary = document.getElementById('settingsNetworkModeSummary');
        if (settingsNetSummary) {
            settingsNetSummary.innerText = getModeLabel(state.networkMode);
        }
        const settingsUrlText = document.getElementById('settingsEffectiveUrlText');
        if (settingsUrlText) {
            settingsUrlText.innerText = state.effectiveConnectUrl || (state.networkMode === 'cloudflare_quick' ? 'Waiting for Cloudflare Quick Tunnel...' : 'Configure in Setup Wizard');
        }

        const netStatusTunnel = document.getElementById('netStatusTunnel');
        if (netStatusTunnel) {
            const shortLbl = getModeShortLabel(state.networkMode);
            if (state.networkMode === 'cloudflare_quick' && !state.hasCloudflared && !state.activeTunnelUrl) {
                netStatusTunnel.innerHTML = `<span class="header-dot-amber"></span><span>${esc(shortLbl)} (Needs binary)</span>`;
            } else if (state.networkMode === 'cloudflare_quick' && !state.activeTunnelUrl) {
                netStatusTunnel.innerHTML = `<span class="header-dot-amber"></span><span>${esc(shortLbl)} (Starting...)</span>`;
            } else {
                netStatusTunnel.innerHTML = `<span class="header-dot-green"></span><span>${esc(shortLbl)}</span>`;
            }
        }

        const modal = document.getElementById('setupWizardModal');
        if (modal && modal.classList.contains('active')) {
            syncModalFromState(false);
        }

        if (!state.setupCompleted && !autoOpenedOnce && state.pairingPin && state.pairingPin !== '******') {
            autoOpenedOnce = true;
            openSetupWizard(0);
        }
    }

    function syncModalFromState(resetInputs) {
        const state = currentState;
        if (!state) return;

        if (resetInputs) {
            const ownerEl = document.getElementById('setupOwnerName');
            const titleEl = document.getElementById('setupControllerTitle');
            const pinEl = document.getElementById('setupPairingPin');
            const customUrlEl = document.getElementById('setupCustomUrl');
            const cfTokenEl = document.getElementById('setupCfTunnelToken');
            const tsHostEl = document.getElementById('setupTailscaleHost');
            const lanIpEl = document.getElementById('setupLanIp');
            const sigHostEl = document.getElementById('setupSignalHost');
            const fbHostEl = document.getElementById('setupFirebaseHost');

            if (ownerEl) ownerEl.value = state.ownerName || '';
            if (titleEl) titleEl.value = state.controllerTitle || 'Integ®ate-RP';
            if (pinEl) pinEl.value = (state.pairingPin && state.pairingPin !== '******') ? state.pairingPin : '';
            if (customUrlEl) customUrlEl.value = state.customPublicUrl || '';
            if (cfTokenEl) {
                cfTokenEl.value = '';
                cfTokenEl.placeholder = state.hasCloudflareTunnelToken ? 'Saved token stored (leave blank to keep)' : 'eyJhIjoi... (from Cloudflare Zero Trust)';
            }
            if (tsHostEl) {
                tsHostEl.value = state.tailscaleHost || state.detectedNetwork?.tailscale?.[0]?.ip || state.detectedNetwork?.vpn?.[0]?.ip || '';
            }
            if (lanIpEl) {
                lanIpEl.value = state.lanIpOverride || state.detectedNetwork?.lan?.[0]?.ip || '';
            }
            if (sigHostEl) sigHostEl.value = state.signalHost || '';
            if (fbHostEl) fbHostEl.value = state.firebaseDbHost || '';
        }

        renderDetectedIpChips();
        renderCloudflaredStatus();
        renderPairingStage();
        highlightModeCards();
        toggleModeConfigSections();
    }

    function renderDetectedIpChips() {
        const state = currentState || {};
        const nets = state.detectedNetwork || { lan: [], tailscale: [], vpn: [] };

        const tsBox = document.getElementById('setupDetectedTailscaleChips');
        if (tsBox) {
            const allVpn = [...(nets.tailscale || []), ...(nets.vpn || [])];
            if (allVpn.length === 0) {
                tsBox.innerHTML = '<span style="font-size:11px; color:#94A3B8;">No 100.x Tailscale or WireGuard/ZeroTier adapter detected on this PC yet — you can still type your IP or MagicDNS name.</span>';
            } else {
                tsBox.innerHTML = allVpn.map(item =>
                    `<button type="button" class="setup-chip-btn" onclick="window.SetupWizard.pickHost('setupTailscaleHost','${esc(item.ip)}')">${esc(item.ip)} <span style="opacity:.65;">(${esc(item.name)})</span></button>`
                ).join('');
            }
        }

        const lanBox = document.getElementById('setupDetectedLanChips');
        if (lanBox) {
            const lanList = nets.lan || [];
            if (lanList.length === 0) {
                lanBox.innerHTML = '<span style="font-size:11px; color:#94A3B8;">No active LAN IPv4 adapters detected.</span>';
            } else {
                lanBox.innerHTML = lanList.map(item =>
                    `<button type="button" class="setup-chip-btn" onclick="window.SetupWizard.pickHost('setupLanIp','${esc(item.ip)}')">${esc(item.ip)} <span style="opacity:.65;">(${esc(item.name)})</span></button>`
                ).join('');
            }
        }
    }

    function renderCloudflaredStatus() {
        const box = document.getElementById('setupCloudflaredBanner');
        if (!box || !currentState) return;
        if (currentState.hasCloudflared) {
            box.innerHTML = `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px 12px; border-radius:10px; background:rgba(16,185,129,0.08); border:1px solid rgba(16,185,129,0.28);">
                    <div style="font-size:12px; color:#E2E8F0;">
                        <strong style="color:#34D399;">cloudflared Ready</strong> (${esc(currentState.cloudflaredSource)})
                        ${currentState.activeTunnelUrl ? `<div style="font-family:var(--font-mono); font-size:11px; color:#FBBF24; margin-top:3px;">${esc(currentState.activeTunnelUrl)}</div>` : '<div style="font-size:11px; color:#94A3B8; margin-top:2px;">Tunnel initializes when Cloudflare mode is active.</div>'}
                    </div>
                </div>
            `;
        } else {
            box.innerHTML = `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; padding:10px 12px; border-radius:10px; background:rgba(245,158,11,0.10); border:1px solid rgba(245,158,11,0.35);">
                    <div style="font-size:12px; color:#FDE68A; flex:1 1 220px;">
                        <strong>cloudflared binary not installed</strong>
                        <div style="font-size:11px; color:#CBD5E1; margin-top:2px;">Download official Cloudflare binary (~55 MB) into <code style="color:#FBBF24;">pc-controller/tools/</code> or pick Tailscale / LAN.</div>
                    </div>
                    <button type="button" class="setup-amber-btn" id="btnDownloadCloudflared" onclick="window.SetupWizard.downloadCloudflared()" ${isDownloadingCf ? 'disabled' : ''}>
                        ${isDownloadingCf ? 'Downloading...' : 'Download cloudflared'}
                    </button>
                </div>
            `;
        }
    }

    function renderPairingStage() {
        const state = currentState;
        if (!state) return;
        const urlEl = document.getElementById('setupPairUrlDisplay');
        const pinEl = document.getElementById('setupPairPinDisplay');
        const modeEl = document.getElementById('setupPairModeBadge');
        const qrImg = document.getElementById('setupQrImg');
        const payloadBox = document.getElementById('setupPairPayloadInput');

        const url = state.effectiveConnectUrl || getSelectedModeUrlHint(state, state.networkMode);
        if (urlEl) {
            urlEl.innerText = url || (state.networkMode === 'cloudflare_quick' ? 'Waiting for Cloudflare URL (click Refresh QR in 3s)...' : 'No endpoint set yet');
        }
        if (pinEl) {
            pinEl.innerText = state.pairingPin || '------';
        }
        if (modeEl) {
            modeEl.innerText = getModeLabel(state.networkMode);
        }
        if (payloadBox) {
            payloadBox.value = state.qrPayload || JSON.stringify({
                app: 'integrate-rp',
                v: 1,
                url: url || '',
                pin: state.pairingPin || '',
                signalHost: state.signalHost || '',
                firebaseDbHost: state.firebaseDbHost || ''
            });
        }
        if (qrImg) {
            qrImg.src = `/api/setup/qr.svg?t=${Date.now()}`;
        }
    }

    function highlightModeCards() {
        document.querySelectorAll('.setup-mode-card').forEach(el => {
            const mode = el.getAttribute('data-mode');
            el.classList.toggle('active', mode === selectedMode);
        });
    }

    function toggleModeConfigSections() {
        const showCloudflareBanner = (selectedMode === 'cloudflare_quick' || selectedMode === 'cloudflare_named');
        const cfBanner = document.getElementById('setupCloudflaredBanner');
        const cfNamedGroup = document.getElementById('setupGroupCfNamed');
        const customUrlGroup = document.getElementById('setupGroupCustomUrl');
        const tsGroup = document.getElementById('setupGroupTailscale');
        const lanGroup = document.getElementById('setupGroupLan');
        const usbGroup = document.getElementById('setupGroupUsb');
        const relayGroup = document.getElementById('setupGroupRelayOptional');

        if (cfBanner) cfBanner.style.display = showCloudflareBanner ? 'block' : 'none';
        if (cfNamedGroup) cfNamedGroup.style.display = selectedMode === 'cloudflare_named' ? 'block' : 'none';
        if (customUrlGroup) customUrlGroup.style.display = (selectedMode === 'custom_url' || selectedMode === 'cloudflare_named') ? 'block' : 'none';
        if (tsGroup) tsGroup.style.display = selectedMode === 'tailscale' ? 'block' : 'none';
        if (lanGroup) lanGroup.style.display = selectedMode === 'lan' ? 'block' : 'none';
        if (usbGroup) usbGroup.style.display = selectedMode === 'usb_adb' ? 'block' : 'none';
        if (relayGroup) relayGroup.style.display = (selectedMode === 'cloudflare_quick' || selectedMode === 'custom_url') ? 'block' : 'none';

        const urlLbl = document.getElementById('setupCustomUrlLabel');
        if (urlLbl) {
            urlLbl.innerText = selectedMode === 'cloudflare_named'
                ? 'Permanent Cloudflare Hostname (e.g. https://rp.yourdomain.com)'
                : 'External Public URL (ngrok, Bore, localtunnel, SSH-R, or DDNS)';
        }
    }

    function setStep(stepIdx) {
        activeStep = Math.max(0, Math.min(2, stepIdx));
        for (let i = 0; i < 3; i++) {
            const pill = document.getElementById(`setupStepPill${i}`);
            const panel = document.getElementById(`setupStepPanel${i}`);
            if (pill) {
                pill.classList.toggle('active', i === activeStep);
                pill.classList.toggle('done', i < activeStep);
            }
            if (panel) {
                panel.style.display = i === activeStep ? 'flex' : 'none';
            }
        }
        if (activeStep === 2) {
            renderPairingStage();
        }
    }

    function selectMode(mode) {
        if (!MODE_META[mode]) return;
        selectedMode = mode;
        highlightModeCards();
        toggleModeConfigSections();
    }

    function pickHost(inputId, value) {
        const el = document.getElementById(inputId);
        if (el) el.value = value;
    }

    function generateRandomPin() {
        const pin = String(Math.floor(100000 + Math.random() * 900000));
        const p1 = document.getElementById('setupPairingPin');
        const p2 = document.getElementById('settingsPairingPin');
        if (p1) p1.value = pin;
        if (p2) p2.value = pin;
        return pin;
    }

    async function saveSetupAndContinue(goToPairStep) {
        if (isSavingSetup) return;
        const ownerName = (document.getElementById('setupOwnerName')?.value || '').trim();
        const controllerTitle = (document.getElementById('setupControllerTitle')?.value || 'Integ®ate-RP').trim();
        const pairingPin = (document.getElementById('setupPairingPin')?.value || '').replace(/\D/g, '');
        if (!ownerName) {
            notify('Name Required', 'Enter your display name to personalize your console.', 'error');
            setStep(0);
            document.getElementById('setupOwnerName')?.focus();
            return;
        }
        if (pairingPin.length !== 6) {
            notify('Invalid PIN', 'Pairing PIN must be exactly 6 numeric digits.', 'error');
            setStep(0);
            document.getElementById('setupPairingPin')?.focus();
            return;
        }

        const customUrlVal = (document.getElementById('setupCustomUrl')?.value || '').trim();
        const cfTokenVal = (document.getElementById('setupCfTunnelToken')?.value || '').trim();
        const tsHostVal = (document.getElementById('setupTailscaleHost')?.value || '').trim();
        const lanIpVal = (document.getElementById('setupLanIp')?.value || '').trim();
        const signalHostVal = (document.getElementById('setupSignalHost')?.value || '').trim();
        const fbHostVal = (document.getElementById('setupFirebaseHost')?.value || '').trim();

        if (selectedMode === 'cloudflare_named' && !cfTokenVal && !currentState?.hasCloudflareTunnelToken) {
            notify('Tunnel Token Needed', 'Paste your Cloudflare Tunnel Token for Named Tunnel mode.', 'error');
            return;
        }
        if (selectedMode === 'custom_url' && !customUrlVal) {
            notify('URL Needed', 'Enter your public ngrok / Bore / reverse-tunnel URL.', 'error');
            return;
        }

        const payload = {
            ownerName,
            controllerTitle,
            pairingPin,
            networkMode: selectedMode,
            customPublicUrl: customUrlVal,
            tailscaleHost: tsHostVal,
            lanIpOverride: lanIpVal,
            signalHost: signalHostVal,
            firebaseDbHost: fbHostVal
        };
        if (cfTokenVal) {
            payload.cloudflareTunnelToken = cfTokenVal;
        }

        isSavingSetup = true;
        const saveBtn = document.getElementById('btnSetupSaveApply');
        if (saveBtn) saveBtn.disabled = true;

        try {
            const res = await fetch('/api/setup/configure', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                throw new Error(data.error || `HTTP ${res.status}`);
            }
            applyStateToDashboard(data.setupState);
            notify('Configuration Saved', `Profile "${ownerName}" & ${getModeShortLabel(selectedMode)} active.`, 'success');
            if (goToPairStep) {
                setStep(2);
                setTimeout(() => { refreshStateFromServer(); }, 2500);
            }
        } catch (err) {
            notify('Setup Save Failed', err.message, 'error');
        } finally {
            isSavingSetup = false;
            if (saveBtn) saveBtn.disabled = false;
        }
    }

    async function downloadCloudflared() {
        if (isDownloadingCf) return;
        isDownloadingCf = true;
        renderCloudflaredStatus();
        try {
            const res = await fetch('/api/setup/download-cloudflared', { method: 'POST' });
            const data = await res.json();
            if (!res.ok || !data.success) {
                throw new Error(data.error || `HTTP ${res.status}`);
            }
            notify('cloudflared Installed', 'Official Cloudflare tunnel binary is ready.', 'success');
            if (data.setupState) applyStateToDashboard(data.setupState);
            setTimeout(() => { refreshStateFromServer(); }, 2500);
        } catch (err) {
            notify('Download Failed', err.message, 'error');
        } finally {
            isDownloadingCf = false;
            renderCloudflaredStatus();
        }
    }

    async function refreshStateFromServer() {
        try {
            const res = await fetch('/api/setup/state');
            if (!res.ok) return;
            const data = await res.json();
            if (data && data.success) applyStateToDashboard(data);
        } catch (_) {}
    }

    async function saveSettingsPanel() {
        const ownerName = (document.getElementById('settingsOwnerName')?.value || '').trim();
        const controllerTitle = (document.getElementById('settingsControllerTitle')?.value || 'Integ®ate-RP').trim();
        const pairingPin = (document.getElementById('settingsPairingPin')?.value || '').replace(/\D/g, '');
        if (!ownerName) {
            notify('Name Required', 'Enter an operator name before saving.', 'error');
            return;
        }
        if (pairingPin.length !== 6) {
            notify('Invalid PIN', 'Pairing PIN must be 6 numeric digits.', 'error');
            return;
        }
        try {
            const res = await fetch('/api/setup/configure', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ownerName, controllerTitle, pairingPin })
            });
            const data = await res.json();
            if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
            applyStateToDashboard(data.setupState);
            notify('Settings Updated', 'Profile name and pairing PIN updated cleanly.', 'success');
        } catch (err) {
            notify('Save Failed', err.message, 'error');
        }
    }

    function copyPairPayload() {
        const el = document.getElementById('setupPairPayloadInput');
        if (!el) return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(el.value).then(() => {
                notify('Copied Config', 'Paste this JSON into the Android Pair dialog -> Tunnel / Direct URL.', 'success');
            }).catch(() => {
                el.select();
                document.execCommand('copy');
            });
        } else {
            el.select();
            document.execCommand('copy');
            notify('Copied Config', 'Pairing config copied to clipboard.', 'success');
        }
    }

    function ensureModalInjected() {
        if (document.getElementById('setupWizardModal')) return;

        const style = document.createElement('style');
        style.textContent = `
            #setupWizardModal.app-modal-overlay {
                z-index: 10500;
                padding: 18px;
                background: rgba(6, 8, 12, 0.84);
                backdrop-filter: blur(10px);
            }
            .setup-wizard-card {
                width: 100%;
                max-width: 780px;
                max-height: 92vh;
                background: #0D1018;
                border: 1px solid rgba(245, 158, 11, 0.28);
                border-radius: 16px;
                box-shadow: 0 24px 64px rgba(0, 0, 0, 0.78);
                display: flex;
                flex-direction: column;
                overflow: hidden;
            }
            .setup-header {
                padding: 18px 22px;
                border-bottom: 1px solid rgba(255, 255, 255, 0.07);
                background: #121520;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 12px;
            }
            .setup-steps-bar {
                display: flex;
                gap: 8px;
                padding: 12px 22px;
                background: #0B0D14;
                border-bottom: 1px solid rgba(255, 255, 255, 0.06);
                flex-wrap: wrap;
            }
            .setup-step-pill {
                flex: 1 1 160px;
                padding: 8px 12px;
                border-radius: 10px;
                background: #141724;
                border: 1px solid rgba(255, 255, 255, 0.07);
                color: #94A3B8;
                font-size: 12px;
                font-weight: 600;
                cursor: pointer;
                text-align: left;
                transition: border-color .15s, background .15s, color .15s;
            }
            .setup-step-pill.active {
                background: rgba(245, 158, 11, 0.14);
                border-color: rgba(245, 158, 11, 0.55);
                color: #FBBF24;
            }
            .setup-step-pill.done {
                border-color: rgba(196, 181, 253, 0.35);
                color: #DDD6FE;
            }
            .setup-body {
                padding: 20px 22px;
                overflow-y: auto;
                flex: 1;
            }
            .setup-step-panel {
                display: none;
                flex-direction: column;
                gap: 14px;
            }
            .setup-field-label {
                display: block;
                font-size: 12px;
                font-weight: 600;
                color: #CBD5E1;
                margin-bottom: 6px;
            }
            .setup-input {
                width: 100%;
                box-sizing: border-box;
                background: #121622;
                border: 1px solid rgba(255, 255, 255, 0.1);
                border-radius: 9px;
                padding: 10px 12px;
                color: #FFFFFF;
                font-size: 13px;
                outline: none;
            }
            .setup-input:focus {
                border-color: #F59E0B;
            }
            .setup-mode-grid {
                display: grid;
                grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
                gap: 10px;
            }
            .setup-mode-card {
                background: #121521;
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 11px;
                padding: 12px;
                cursor: pointer;
                text-align: left;
                transition: border-color .15s, background .15s;
            }
            .setup-mode-card:hover {
                border-color: rgba(245, 158, 11, 0.35);
                background: #171B2B;
            }
            .setup-mode-card.active {
                background: rgba(245, 158, 11, 0.11);
                border-color: #F59E0B;
            }
            .setup-mode-badge {
                display: inline-block;
                font-size: 10px;
                font-weight: 700;
                color: #C4B5FD;
                background: rgba(139, 92, 246, 0.16);
                border: 1px solid rgba(196, 181, 253, 0.28);
                padding: 2px 7px;
                border-radius: 999px;
                margin-bottom: 6px;
            }
            .setup-subcard {
                background: #111420;
                border: 1px solid rgba(255, 255, 255, 0.07);
                border-radius: 10px;
                padding: 13px;
            }
            .setup-chip-btn {
                background: #181C2C;
                border: 1px solid rgba(245, 158, 11, 0.32);
                color: #FBBF24;
                font-family: var(--font-mono);
                font-size: 11px;
                padding: 4px 9px;
                border-radius: 999px;
                cursor: pointer;
            }
            .setup-chip-btn:hover {
                background: rgba(245, 158, 11, 0.18);
            }
            .setup-amber-btn {
                background: linear-gradient(135deg, #F59E0B 0%, #D97706 100%);
                color: #090A0E;
                border: none;
                border-radius: 8px;
                padding: 9px 16px;
                font-size: 12.5px;
                font-weight: 700;
                cursor: pointer;
            }
            .setup-amber-btn:disabled {
                opacity: 0.6;
                cursor: not-allowed;
            }
            .setup-secondary-btn {
                background: #171B29;
                color: #E2E8F0;
                border: 1px solid rgba(255, 255, 255, 0.12);
                border-radius: 8px;
                padding: 9px 14px;
                font-size: 12.5px;
                font-weight: 600;
                cursor: pointer;
            }
            .setup-footer {
                padding: 14px 22px;
                border-top: 1px solid rgba(255, 255, 255, 0.07);
                background: #121520;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                flex-wrap: wrap;
            }
            @media (max-width: 640px) {
                .setup-pair-grid { grid-template-columns: 1fr !important; }
                #setupWizardModal.app-modal-overlay { padding: 10px; }
                .setup-header { padding: 14px 16px; }
                .setup-steps-bar { padding: 10px 14px; }
                .setup-step-pill { flex: 1 1 110px; font-size: 11px; padding: 7px 10px; }
                .setup-body { padding: 14px 16px; }
                .setup-footer { padding: 12px 16px; }
            }
        `;
        document.head.appendChild(style);

        const modeCardsHtml = Object.entries(MODE_META).map(([id, m]) => `
            <button type="button" class="setup-mode-card" data-mode="${id}" onclick="window.SetupWizard.selectMode('${id}')">
                <div class="setup-mode-badge">${esc(m.badge)}</div>
                <div style="font-size:13px; font-weight:700; color:#FFF; margin-bottom:4px;">${esc(m.label)}</div>
                <div style="font-size:11.5px; color:#94A3B8; line-height:1.45;">${esc(m.desc)}</div>
            </button>
        `).join('');

        const wrapper = document.createElement('div');
        wrapper.innerHTML = `
            <div class="app-modal-overlay" id="setupWizardModal">
                <div class="setup-wizard-card" onclick="event.stopPropagation()">
                    <div class="setup-header">
                        <div style="display:flex; align-items:center; gap:12px;">
                            <img src="/logo.png" alt="Logo" style="width:34px; height:34px; object-fit:contain;">
                            <div>
                                <div style="font-size:16px; font-weight:700; color:#FFF;">Welcome to Integ®ate-RP Setup</div>
                                <div style="font-size:11.5px; color:#94A3B8;">Personalize your profile, choose your network transport, and pair your phone</div>
                            </div>
                        </div>
                        <button type="button" class="setup-secondary-btn" onclick="window.SetupWizard.close()" style="padding:6px 10px;">Close</button>
                    </div>

                    <div class="setup-steps-bar">
                        <button type="button" class="setup-step-pill active" id="setupStepPill0" onclick="window.SetupWizard.setStep(0)">1. Name &amp; Pairing PIN</button>
                        <button type="button" class="setup-step-pill" id="setupStepPill1" onclick="window.SetupWizard.setStep(1)">2. Configure Network</button>
                        <button type="button" class="setup-step-pill" id="setupStepPill2" onclick="window.SetupWizard.setStep(2)">3. Pair Android &amp; QR</button>
                    </div>

                    <div class="setup-body">
                        <div class="setup-step-panel" id="setupStepPanel0" style="display:flex;">
                            <div>
                                <label class="setup-field-label" for="setupOwnerName">Your Display Name *</label>
                                <input type="text" id="setupOwnerName" class="setup-input" placeholder="e.g. Alex" maxlength="48">
                                <div style="font-size:11px; color:#64748B; margin-top:4px;">Shown in your dashboard greeting and top-right operator profile badge.</div>
                            </div>
                            <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap:12px;">
                                <div>
                                    <label class="setup-field-label" for="setupControllerTitle">Controller Label</label>
                                    <input type="text" id="setupControllerTitle" class="setup-input" placeholder="Integ®ate-RP" maxlength="48">
                                </div>
                                <div>
                                    <label class="setup-field-label" for="setupPairingPin">6-Digit Pairing PIN</label>
                                    <div style="display:flex; gap:8px;">
                                        <input type="text" id="setupPairingPin" class="setup-input" maxlength="6" style="font-family:var(--font-mono); letter-spacing:2px;">
                                        <button type="button" class="setup-secondary-btn" onclick="window.SetupWizard.generateRandomPin()" title="Generate random PIN">Random</button>
                                    </div>
                                </div>
                            </div>
                            <div style="display:flex; justify-content:flex-end; margin-top:6px;">
                                <button type="button" class="setup-amber-btn" onclick="window.SetupWizard.nextFromProfile()">Next: Configure Network →</button>
                            </div>
                        </div>

                        <div class="setup-step-panel" id="setupStepPanel1">
                            <div class="setup-mode-grid">${modeCardsHtml}</div>

                            <div id="setupCloudflaredBanner" style="display:none;"></div>

                            <div class="setup-subcard" id="setupGroupTailscale" style="display:none;">
                                <label class="setup-field-label" for="setupTailscaleHost">Tailscale / WireGuard IP or MagicDNS Hostname</label>
                                <input type="text" id="setupTailscaleHost" class="setup-input" placeholder="100.x.y.z or my-pc.tailnet-abc.ts.net" style="font-family:var(--font-mono);">
                                <div style="margin-top:8px;">
                                    <div style="font-size:11px; color:#94A3B8; margin-bottom:5px;">Detected Tunnel Interfaces (click to select):</div>
                                    <div id="setupDetectedTailscaleChips" style="display:flex; flex-wrap:wrap; gap:6px;"></div>
                                </div>
                            </div>

                            <div class="setup-subcard" id="setupGroupLan" style="display:none;">
                                <label class="setup-field-label" for="setupLanIp">PC Local Wi-Fi / Ethernet IPv4</label>
                                <input type="text" id="setupLanIp" class="setup-input" placeholder="192.168.1.50" style="font-family:var(--font-mono);">
                                <div style="margin-top:8px;">
                                    <div style="font-size:11px; color:#94A3B8; margin-bottom:5px;">Detected LAN Interfaces:</div>
                                    <div id="setupDetectedLanChips" style="display:flex; flex-wrap:wrap; gap:6px;"></div>
                                </div>
                            </div>

                            <div class="setup-subcard" id="setupGroupCfNamed" style="display:none;">
                                <label class="setup-field-label" for="setupCfTunnelToken">Cloudflare Tunnel Token</label>
                                <input type="password" id="setupCfTunnelToken" class="setup-input" placeholder="eyJhIjoi..." style="font-family:var(--font-mono);">
                            </div>

                            <div class="setup-subcard" id="setupGroupCustomUrl" style="display:none;">
                                <label class="setup-field-label" id="setupCustomUrlLabel" for="setupCustomUrl">External Public URL</label>
                                <input type="text" id="setupCustomUrl" class="setup-input" placeholder="https://example.ngrok-free.app or https://rp.yourdomain.com" style="font-family:var(--font-mono);">
                            </div>

                            <div class="setup-subcard" id="setupGroupUsb" style="display:none;">
                                <div style="font-size:12px; color:#E2E8F0; line-height:1.5;">
                                    <strong>USB Debugging Mode:</strong> Enable <em>USB Debugging</em> on your Android phone and plug in a USB cable. Server automatically runs <code style="color:#FBBF24;">adb reverse tcp:2018 tcp:2018</code> every 15s so the phone reaches <code style="color:#FBBF24;">http://127.0.0.1:2018</code> with &lt;1ms latency.
                                </div>
                            </div>

                            <details class="setup-subcard" id="setupGroupRelayOptional" style="display:none;">
                                <summary style="cursor:pointer; font-size:12px; font-weight:600; color:#C4B5FD;">Optional: Own Cloudflare Worker / Firebase RTDB Matchmaker (for 6-digit PIN auto-discovery across changing URLs)</summary>
                                <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap:10px; margin-top:10px;">
                                    <div>
                                        <label class="setup-field-label" for="setupSignalHost">Cloudflare Worker Host</label>
                                        <input type="text" id="setupSignalHost" class="setup-input" placeholder="my-broker.myname.workers.dev" style="font-family:var(--font-mono);">
                                    </div>
                                    <div>
                                        <label class="setup-field-label" for="setupFirebaseHost">Firebase RTDB Host</label>
                                        <input type="text" id="setupFirebaseHost" class="setup-input" placeholder="my-project-default-rtdb.firebaseio.com" style="font-family:var(--font-mono);">
                                    </div>
                                </div>
                                <div style="font-size:11px; color:#94A3B8; margin-top:8px;">Leave blank if pairing via QR Code, Direct Tunnel URL, Tailscale, or LAN/USB. Deploy <code style="color:#FBBF24;">pc-controller/tools/cloudflare-worker-broker.js</code> to use your own broker.</div>
                            </details>

                            <div style="display:flex; justify-content:space-between; gap:10px; margin-top:6px;">
                                <button type="button" class="setup-secondary-btn" onclick="window.SetupWizard.setStep(0)">← Back</button>
                                <button type="button" class="setup-amber-btn" id="btnSetupSaveApply" onclick="window.SetupWizard.saveSetupAndContinue(true)">Save &amp; Generate Pairing QR →</button>
                            </div>
                        </div>

                        <div class="setup-step-panel" id="setupStepPanel2">
                            <div style="display:grid; grid-template-columns: 230px 1fr; gap:18px; align-items:center;" class="setup-pair-grid">
                                <div style="background:#FFFFFF; border:3px solid #F59E0B; border-radius:12px; padding:10px; display:flex; align-items:center; justify-content:center;">
                                    <img id="setupQrImg" alt="Pairing QR Code" style="width:200px; height:200px; display:block;">
                                </div>
                                <div style="display:flex; flex-direction:column; gap:10px; min-width:0;">
                                    <div>
                                        <span class="setup-mode-badge" id="setupPairModeBadge">Cloudflare Quick Tunnel</span>
                                        <div style="font-size:12px; color:#94A3B8;">Endpoint URL</div>
                                        <div id="setupPairUrlDisplay" style="font-family:var(--font-mono); font-size:12.5px; color:#FBBF24; word-break:break-all; margin-top:2px;">--</div>
                                    </div>
                                    <div>
                                        <div style="font-size:12px; color:#94A3B8;">Pairing PIN</div>
                                        <div id="setupPairPinDisplay" style="font-family:var(--font-mono); font-size:22px; font-weight:800; color:#FFF; letter-spacing:3px;">------</div>
                                    </div>
                                    <div>
                                        <div style="font-size:11px; color:#94A3B8; margin-bottom:4px;">Setup Config (for Android "Paste Setup Config / Direct URL"):</div>
                                        <div style="display:flex; gap:8px;">
                                            <input type="text" id="setupPairPayloadInput" class="setup-input" readonly style="font-family:var(--font-mono); font-size:11px;">
                                            <button type="button" class="setup-amber-btn" onclick="window.SetupWizard.copyPairPayload()">Copy</button>
                                        </div>
                                    </div>
                                    <div style="font-size:11px; color:#94A3B8; line-height:1.45;">
                                        Open <strong>Integ®ate-RP</strong> on Android → tap <strong>PAIR WITH PC</strong> and paste this config JSON (or enter URL + 6-digit PIN).
                                    </div>
                                </div>
                            </div>
                            <div style="display:flex; justify-content:space-between; gap:10px; margin-top:6px;">
                                <button type="button" class="setup-secondary-btn" onclick="window.SetupWizard.setStep(1)">← Edit Network</button>
                                <div style="display:flex; gap:8px;">
                                    <button type="button" class="setup-secondary-btn" onclick="window.SetupWizard.refreshStateFromServer()">Refresh QR / URL</button>
                                    <button type="button" class="setup-amber-btn" onclick="window.SetupWizard.close()">Done — Enter Console</button>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div class="setup-footer">
                        <span style="font-size:11px; color:#64748B;">Saved locally to <code style="color:#94A3B8;">pc-controller/config.json</code> (gitignored). Reopen anytime via top-right profile or Settings.</span>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(wrapper.firstElementChild);
    }

    function openSetupWizard(stepIdx = 0) {
        ensureModalInjected();
        const modal = document.getElementById('setupWizardModal');
        if (modal) modal.classList.add('active');
        syncModalFromState(true);
        setStep(stepIdx);
    }

    function closeSetupWizard() {
        const modal = document.getElementById('setupWizardModal');
        if (modal) modal.classList.remove('active');
    }

    function nextFromProfile() {
        const ownerName = (document.getElementById('setupOwnerName')?.value || '').trim();
        const pin = (document.getElementById('setupPairingPin')?.value || '').replace(/\D/g, '');
        if (!ownerName) {
            notify('Name Required', 'Enter your display name first.', 'error');
            document.getElementById('setupOwnerName')?.focus();
            return;
        }
        if (pin.length !== 6) {
            notify('Invalid PIN', 'Pairing PIN must be 6 digits.', 'error');
            document.getElementById('setupPairingPin')?.focus();
            return;
        }
        setStep(1);
    }

    window.SetupWizard = {
        hydrate: applyStateToDashboard,
        open: openSetupWizard,
        close: closeSetupWizard,
        setStep,
        selectMode,
        pickHost,
        generateRandomPin,
        nextFromProfile,
        saveSetupAndContinue,
        downloadCloudflared,
        refreshStateFromServer,
        copyPairPayload,
        saveSettingsPanel,
        getModeShortLabel
    };

    window.openSetupWizardModal = openSetupWizard;
    window.saveSettingsPanel = saveSettingsPanel;
    window.generateSettingsRandomPin = generateRandomPin;

    document.addEventListener('DOMContentLoaded', () => {
        refreshStateFromServer();
    });
})();
