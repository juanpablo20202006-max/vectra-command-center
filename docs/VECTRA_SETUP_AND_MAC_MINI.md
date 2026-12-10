# Vectra Command Center — Windows, LAN Mobile, Mac mini (8 GB) & Tailscale Guide

**Vectra Command Center** is a local-first AI agent, project, and creative production command center built on **Habblaud**, preserving its pixel-art virtual office while adding:
- **Google Antigravity (`agy`)**, **Hermes Agent**, and **OpenCode** adapters
- **Project Registry** (including **Civica** and **Vectra Command Center**)
- **Creative Direction ("Directora Creativa")** + **`videos-explicativos-claude.zip`** integration

---

## 1. Windows Setup & Running Locally

```powershell
cd "C:\Users\JUAN PABLO\repos\vectra-command-center"
npm install
npm run vectra:doctor
npm run build
npm start
```
- Local UI (loopback only): `http://127.0.0.1:4747`
- `server/index.ts` automatically loads `.env` via `process.loadEnvFile('.env')` on startup.

---

## 2. Mobile LAN Access (Same Wi-Fi)

1. **Generate credentials & TLS certificates** (already configured in `.env` with `scrypt` hash):
   ```powershell
   npm run remote:setup
   ```
2. **Allow port 4748 on Private Wi-Fi in Windows Firewall** (run once in an **Administrator** PowerShell):
   ```powershell
   New-NetFirewallRule -DisplayName "Vectra Command Center Remote HTTPS (4748)" -Direction Inbound -Protocol TCP -LocalPort 4748 -Action Allow -Profile Private
   ```
3. **Start Vectra** (`npm start`) and open from your phone on the same Wi-Fi:
   - `https://192.168.1.7:4748` (or `https://vectra.local:4748` when `npm run remote:mdns` is running)
   - Accept the self-signed warning on first visit, install the Habblaud CA certificate (`/remote/ca.crt`), and verify the CA fingerprint.
4. **Permissions**:
   - `HABBLAUD_REMOTE_ALLOW=permissions,messages,spawn` enables viewing, approving, sending instructions, and spawning tasks.
   - `terminal` is **not** enabled remotely by default.

---

## 3. Video Production Engine (`videos-explicativos-claude.zip`)

- **Technology**: Deterministic HTML5 + SVG + CSS + JS (`motor/explica.js`, `window.seek(t)`), rendered via Playwright + Google Chrome headless and encoded with FFmpeg (`scripts/render.mjs`, `scripts/voz.py`, `scripts/mezcla.py`).
- **Original ZIP**: Never modified; Vectra extracts it on demand to `<dataDir>/video-engine/videos-explicativos-claude/`.
- **Required dependencies**: Node.js 22+, Python 3 (`numpy`, `scipy`), `ffmpeg`/`ffprobe`, Google Chrome, `playwright`.

---

## 4. Mac mini Migration Guide (8 GB RAM / 256 GB Storage)

### Hardware & Resource Strategy (8 GB RAM / 256 GB SSD)
1. **24/7 Lightweight Control Plane**: Keep only the Vectra Command Center server (`~80-120 MB` RAM) and `opencode serve` (on-demand, auto-sleeps after 30 min idle) running continuously via `launchd`.
2. **On-Demand Heavy Processes**:
   - Launch `agy -p`, `hermes -z`, `opencode run`, and Chrome/FFmpeg video renders only when tasks are active.
   - Avoid running multiple heavy headless Chrome renders (`render.mjs`) simultaneously on 8 GB RAM; run one render at a time (`--calidad final` only after `comprobar` passes).
   - Periodically prune `<dataDir>/video-engine` render caches and old `resultados/` intermediates to protect the 256 GB SSD.

### macOS Installation Steps
1. **Base toolchain**:
   ```bash
   brew install node@22 git openssl ffmpeg python3
   pip3 install numpy scipy
   ```
2. **AI tools**:
   - Install **Google Antigravity (`agy`)** to `/usr/local/bin/agy` or `~/.local/bin/agy`.
   - Install **Hermes Agent** (`~/.hermes/config.yaml` and `state.db`; `HermesAdapter` auto-detects `~/.hermes` on macOS).
   - Install **OpenCode** (`~/.opencode/bin/opencode`).
3. **Clone & configure Vectra**:
   ```bash
   git clone <your-private-repo-url> vectra-command-center
   cd vectra-command-center
   npm install
   npm run vectra:doctor
   npm run vectra:hooks:install
   npm run build
   ```
4. **Register Projects (Civica, etc.)**:
   - Clone `git@github.com:termijow/civica.git` on the Mac mini and register it in the **Proyectos** tab (or `vectra-projects.json`).
5. **24/7 Auto-Start & Remote HTTPS**:
   ```bash
   npm run service:install
   npm run remote:setup
   ```
6. **Backups & Updates**:
   - Back up `~/.habblaud/` (`names.json`, `vectra-projects.json`, `vectra-productions.json`, `vectra-audit.jsonl`, `remote-tls/`) and `.env`.
   - Update safely with `git pull && npm install && npm run build` and restart the `launchd` service.

---

## 5. Tailscale Remote Access (From Bogotá or Anywhere)

Instead of opening router ports:
1. Install **Tailscale** on the Mac mini (and on Windows/phone) and sign in to the same Tailnet.
2. Re-run `npm run remote:setup` on the Mac mini so the TLS certificate includes the Mac mini's Tailscale IP (`100.x.y.z`) and MagicDNS hostname (`<mac-mini>.ts.net`).
3. Access `https://<mac-mini-tailscale-ip>:4748` securely over WireGuard-encrypted Tailscale from anywhere without exposing ports to the public Internet.
