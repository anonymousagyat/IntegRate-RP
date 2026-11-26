# Security Policy

## Reporting a Vulnerability
If you discover a security issue (such as authentication bypass on `/ws-phone`, `/api/setup/*`, or hardware-identity blocking), please report it privately via GitHub Security Advisories rather than opening a public issue with exploit steps.

## Deployment Best Practices
- Only expose `http://localhost:2018` over encrypted tunnels (Cloudflare Tunnel, Tailscale WireGuard, `wss://`, or loopback USB ADB).
- Sensitive configuration endpoints (`/api/setup/configure`, `/api/setup/qr.svg`, `/api/setup/download-cloudflared`) are restricted to localhost requests or authenticated device tokens.
- Rotate your Pairing PIN and `deviceToken` anytime from Settings or `POST /api/tunnel-reset-token`.
