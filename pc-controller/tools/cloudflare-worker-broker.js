/**
 * Testcnnct / Integ®ate-RP Signaling, Matchmaker & Permanent Auto-Redirect Broker
 * Deploy to your own Cloudflare Workers account (`wrangler deploy`).
 * Optional Environment Variables (Workers Settings -> Variables):
 *   - FIREBASE_URL: e.g. "https://<your-project>-default-rtdb.firebaseio.com"
 *   - DEFAULT_PIN:  e.g. "123456" (used only when visiting root '/' without '?pin=')
 * Quota: 100,000 free requests/day (0 KV writes required, 0 external dependencies)
 */

const store = new Map();

function cleanupExpired() {
    const now = Date.now();
    for (const [key, item] of store.entries()) {
        if (now - item.timestamp > 30 * 60 * 1000) { // 30 minutes TTL
            store.delete(key);
        }
    }
}

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Content-Type': 'application/json'
};

export default {
    async fetch(request, env, ctx) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { headers: CORS_HEADERS });
        }

        const url = new URL(request.url);
        const path = url.pathname;

        // 1. Explicit Health / JSON Status Endpoint (/health or /status or ?json=1)
        if (path === '/health' || path === '/status' || url.searchParams.get('json') === '1') {
            cleanupExpired();
            return new Response(JSON.stringify({
                status: 'Integ®ate-RP Signal & Redirect Broker Active',
                engine: 'v8-in-memory-zero-deps',
                hasFirebaseFallback: !!(env && env.FIREBASE_URL),
                activeEntries: store.size,
                timestamp: new Date().toISOString()
            }), { headers: CORS_HEADERS });
        }

        // 2. Signaling Endpoints: /sig/:pin/:role (e.g., /sig/testcnnct_<PIN>/phone)
        const sigMatch = path.match(/^\/sig\/([0-9a-zA-Z_-]+)\/([a-zA-Z0-9_-]+)/);
        if (sigMatch) {
            const pin = sigMatch[1];
            const role = sigMatch[2];
            const key = `${pin}:${role}`;

            cleanupExpired();

            // POST: Store signaling packet
            if (request.method === 'POST') {
                try {
                    const body = await request.text();
                    store.set(key, {
                        data: body,
                        timestamp: Date.now()
                    });

                    if (env && env.KV) {
                        try {
                            await env.KV.put(key, body, { expirationTtl: 1800 });
                        } catch (_) {}
                    }

                    return new Response(JSON.stringify({ success: true, key }), {
                        status: 200,
                        headers: CORS_HEADERS
                    });
                } catch (err) {
                    return new Response(JSON.stringify({ error: err.message }), {
                        status: 500,
                        headers: CORS_HEADERS
                    });
                }
            }

            // GET: Retrieve latest packet
            if (request.method === 'GET') {
                if (store.has(key)) {
                    return new Response(store.get(key).data, {
                        status: 200,
                        headers: CORS_HEADERS
                    });
                }

                if (env && env.KV) {
                    try {
                        const val = await env.KV.get(key);
                        if (val) {
                            return new Response(val, {
                                status: 200,
                                headers: CORS_HEADERS
                            });
                        }
                    } catch (_) {}
                }

                return new Response('null', { status: 200, headers: CORS_HEADERS });
            }
        }

        // 3. AUTO-REDIRECT FOR ALL BROWSER VISITS:
        // Handles: '/', '/go', '/dash', '/open', '/:pin', '?pin=XXXXXX'
        let pin = (env && env.DEFAULT_PIN ? String(env.DEFAULT_PIN).replace(/\D/g, '') : '');
        const pinMatch = path.match(/^\/(?:go|open|dash)?\/?([0-9]{4,8})/i);
        if (pinMatch && pinMatch[1]) {
            pin = pinMatch[1];
        } else if (url.searchParams.get('pin')) {
            pin = url.searchParams.get('pin').replace(/\D/g, '');
        }

        cleanupExpired();

        let targetUrl = null;

        if (pin) {
            // Step A: Check in-memory store for phone packet containing tunnel URL
            const candidateKeys = [
                `testcnnct_${pin}:phone`,
                `${pin}:phone`
            ];
            for (const k of candidateKeys) {
                if (store.has(k)) {
                    try {
                        const parsed = JSON.parse(store.get(k).data);
                        if (parsed && parsed.url && typeof parsed.url === 'string' && parsed.url.startsWith('http')) {
                            targetUrl = parsed.url;
                            break;
                        }
                    } catch (_) {}
                }
            }

            // Step B: Optional Firebase RTDB Relay fallback (only when env.FIREBASE_URL is configured)
            const firebaseBase = (env && env.FIREBASE_URL ? String(env.FIREBASE_URL).replace(/\/+$/, '') : '');
            if (!targetUrl && firebaseBase) {
                try {
                    const fbEndpoints = [
                        `${firebaseBase}/pins/testcnnct_${pin}.json`,
                        `${firebaseBase}/pins/${pin}.json`
                    ];
                    for (const fbEndpoint of fbEndpoints) {
                        const fbRes = await fetch(fbEndpoint, { headers: { 'Accept': 'application/json' } });
                        if (fbRes.ok) {
                            const fbData = await fbRes.json();
                            if (fbData && fbData.url && typeof fbData.url === 'string' && fbData.url.startsWith('http')) {
                                targetUrl = fbData.url;
                                break;
                            }
                        }
                    }
                } catch (_) {}
            }
        }

        // Step C: Instant HTTP 302 Redirect to live dashboard!
        if (targetUrl) {
            return Response.redirect(targetUrl, 302);
        }

        // Step D: Elegant Standby Status Card (Warm Amber & Slate dark theme)
        return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Testcnnct — Controller Standby</title>
    <meta http-equiv="refresh" content="5">
    <style>
        body {
            background: #090B10;
            color: #FAF6F0;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            display: flex;
            align-items: center;
            justify-content: center;
            min-height: 100vh;
            margin: 0;
            padding: 20px;
            box-sizing: border-box;
        }
        .card {
            background: #11141F;
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 16px;
            padding: 36px 28px;
            text-align: center;
            max-width: 420px;
            width: 100%;
            box-shadow: 0 16px 40px rgba(0, 0, 0, 0.7);
        }
        .badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            background: rgba(245, 158, 11, 0.12);
            border: 1px solid rgba(245, 158, 11, 0.35);
            color: #F59E0B;
            font-size: 11px;
            font-weight: 700;
            padding: 4px 12px;
            border-radius: 999px;
            text-transform: uppercase;
            letter-spacing: 0.08em;
            margin-bottom: 18px;
        }
        .dot {
            width: 7px;
            height: 7px;
            border-radius: 50%;
            background: #F59E0B;
            animation: pulse 1.5s infinite;
        }
        @keyframes pulse {
            0%, 100% { opacity: 1; transform: scale(1); }
            50% { opacity: 0.4; transform: scale(0.85); }
        }
        h2 {
            font-size: 20px;
            font-weight: 700;
            margin: 0 0 10px 0;
            color: #FFF;
            letter-spacing: 0.2px;
        }
        p {
            font-size: 13px;
            color: #94A3B8;
            line-height: 1.6;
            margin: 0 0 24px 0;
        }
        .pin-pill {
            font-family: ui-monospace, monospace;
            background: #181C2B;
            border: 1px solid rgba(255,255,255,0.06);
            padding: 2px 8px;
            border-radius: 6px;
            color: #F59E0B;
            font-weight: 700;
        }
        .btn {
            display: inline-block;
            background: linear-gradient(135deg, #F59E0B 0%, #D97706 100%);
            color: #090B10;
            font-weight: 700;
            font-size: 13px;
            padding: 10px 24px;
            border-radius: 8px;
            text-decoration: none;
            cursor: pointer;
            border: none;
            transition: opacity 0.2s;
        }
        .btn:hover { opacity: 0.9; }
        .subnote {
            font-size: 11px;
            color: #64748B;
            margin-top: 16px;
        }
    </style>
</head>
<body>
    <div class="card">
        <div class="badge"><span class="dot"></span> Standby</div>
        <h2>PC Controller Standby</h2>
        <p>${pin ? `No active tunnel recorded for PIN <span class="pin-pill">${pin}</span>.` : `Pass your 6-digit pairing PIN in the path or query string (e.g. <span class="pin-pill">/?pin=123456</span>).`}<br>Ensure Integ®ate-RP is running on your PC, then click Retry.</p>
        <button class="btn" onclick="location.reload()">Retry Connection</button>
        <div class="subnote">Auto-refreshing every 5 seconds...</div>
    </div>
</body>
</html>`, {
            status: 503,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
    }
};
