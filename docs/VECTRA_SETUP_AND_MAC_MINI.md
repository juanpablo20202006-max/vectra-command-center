# Vectra Command Center — Setup, LAN Access & Mac mini Migration Guide

**Vectra Command Center** is a local-first AI agent command center built on **Habblaud**, preserving its pixel-art virtual office while adding native adapters for **Google Antigravity (`agy`)**, **Hermes Agent**, and **OpenCode**.

---

## 1. Quick Start (Windows / macOS / Linux)

### Prerequisites
- **Node.js 22.12+** and **npm**
- **Git**
- One or more supported AI tools:
  - **Google Antigravity** (`agy`)
  - **Hermes Agent** (`hermes`)
  - **OpenCode** (`opencode`)
  - *(Optional)* Claude Code, Codex, Grok Build (preserved from Habblaud)

### Install, Build & Run
```bash
npm install
npm run vectra:doctor      # Verify detected tools, versions, DBs, and LAN IP
npm run build              # Build client (Vite) and server (esbuild)
npm start                  # Start server on http://127.0.0.1:4747
```

*(Optional)* Install official Antigravity lifecycle hooks (creates an automatic `.bak` backup of `~/.gemini/config/hooks.json`):
```bash
npm run vectra:hooks:install
```

---

## 2. Mobile / LAN Access (Same Wi-Fi Network)

Habblaud's security model keeps the unauthenticated port (`4747`) strictly bound to `127.0.0.1` (loopback).
For mobile access over your local network, enable the authenticated HTTPS remote listener (`4748`):

1. Run the interactive setup:
   ```bash
   npm run remote:setup
   ```
   This generates a **scrypt** password hash (never plaintext) and local TLS certificates (`ca.crt`, `server.crt`, `server.key`).
2. Start Vectra with the generated environment variables, including:
   ```bash
   HABBLAUD_REMOTE_ALLOW=permissions,messages,spawn
   ```
   *(Never expose `terminal` over LAN unless explicitly required.)*
3. On your phone (on the same Wi-Fi), open `https://<YOUR-LAN-IP>:4748`, install/trust `ca.crt` if prompted, and log in.

---

## 3. Architecture & Real Capabilities vs. Limitations

| Tool | Observation | Spawn | Follow-up Instruction | Stop | Permissions |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Google Antigravity (`agy`)** | SQLite (`conversation_summaries.db`) + 6 official `hooks.json` events | `agy -p --input-format stream-json --output-format stream-json` | Yes (for Vectra-spawned sessions via NDJSON stdin) | Yes (for Vectra-spawned sessions) | `PreToolUse` hook gating |
| **Hermes Agent** | SQLite (`state.db` + `session_turn_leases`) + `config.yaml` | `hermes -z "<prompt>"` | No (one-shot tasks only; external REPL is read-only) | Yes (for Vectra-spawned tasks) | Observed only |
| **OpenCode** | SQLite (`opencode.db` + `parent_id` subagents) + `opencode serve` | `opencode run --format json "<prompt>"` | Yes (`opencode run --session <id>`) | Yes (for Vectra-spawned tasks) | Observed only |

---

## 4. Migration Guide to Mac mini (macOS)

When migrating Vectra Command Center to a **Mac mini**:

1. **Install Base Toolchain (Homebrew)**:
   ```bash
   brew install node@22 git openssl
   ```
2. **Install AI Tools on macOS**:
   - **Google Antigravity**: Install `agy` binary to `/usr/local/bin/agy` or `~/.local/bin/agy` and verify `agy --version`.
   - **Hermes Agent**: Install Hermes (`~/.hermes` on macOS/Linux; `HermesAdapter` automatically resolves `~/.hermes` on macOS vs `%LOCALAPPDATA%\hermes` on Windows).
   - **OpenCode**: Install `opencode` (`~/.opencode/bin/opencode` or Homebrew) and verify `opencode --version`.
3. **Clone & Restore Vectra Command Center**:
   ```bash
   git clone <your-private-repo-url> vectra-command-center
   cd vectra-command-center
   npm install
   npm run vectra:doctor
   npm run vectra:hooks:install
   npm run build
   ```
4. **Configure LaunchAgent / Background Service**:
   ```bash
   npm run service:install    # Uses Habblaud's macOS launchd service installer
   npm run remote:setup       # Re-generate TLS certs for the Mac mini's LAN IP
   ```
5. **Verify**:
   - Run `npm test` and `npm run vectra:doctor`.
   - Open `http://127.0.0.1:4747` locally and `https://<MAC-MINI-LAN-IP>:4748` from your phone.
