# localai-webrtc-demo

WebRTC voice calls with a local AI receptionist that uses **Whisper** (STT), **Ollama** (LLM), and **Piper** (TTS) running entirely on your own hardware.

## How it works

1. Any browser that opens the app sees a **"Reception" peer** (the AI) plus any other connected humans.
2. You call Reception, speak your request (e.g. "I'd like to speak to Matcha").
3. The server transcribes your audio with **Whisper**, sends the transcript to **Ollama** to decide what to do, synthesises a reply with **Piper**, and streams the audio back to you.
4. If Ollama decides to connect two callers, the server hangs up the AI call and sends an `ai-connect` event — the browser automatically calls the target peer directly (P2P WebRTC).

## Project structure

```
.
├── server.js          # Express + WebSocket signalling + AI peer bridge
├── ai-peer.js         # Server-side WebRTC peer (@roamhq/wrtc), audio pipeline
├── wav-utils.js       # WAV read/write + PCM resampling helpers
├── public/
│   └── index.html     # Single-page client
├── .env.example       # All configuration options
└── package.json
```

## Requirements

### On the Node.js server LXC

- **Node.js 18+** (`node --version`)
- **npm**
- **OpenSSL** (for local-dev self-signed cert)
- **Build tools** (for `@roamhq/wrtc` native bindings):
  ```bash
  apt-get install -y build-essential python3 libssl-dev
  ```
- **Access** to the Ollama and Piper/Whisper LXCs (same Proxmox bridge network, e.g. 192.168.20.x)

> **Tip:** You can run the Node server on the same LXC as Piper/Whisper and call Whisper/Piper as local processes. Update `WHISPER_CLI`, `WHISPER_MODEL`, `PIPER_CLI`, `PIPER_MODEL` in `.env` to absolute paths.

---

## Installation

```bash
# 1. Clone your fork
git clone https://github.com/YOUR_USERNAME/localai-webrtc-demo
cd localai-webrtc-demo

# 2. Install dependencies
npm install

# 3. Configure
cp .env.example .env
nano .env     # fill in your paths and Ollama URL
```

---

## Configuration (`.env`)

| Variable | Example | Notes |
|---|---|---|
| `OLLAMA_URL` | `http://192.168.20.24:11434` | Your Ollama LXC address |
| `OLLAMA_MODEL` | `gemma4:latest` | Must be pulled already (`ollama pull gemma4`) |
| `WHISPER_CLI` | `/opt/whisper.cpp/build/bin/whisper-cli` | Full path |
| `WHISPER_MODEL` | `/opt/whisper.cpp/models/ggml-base.en.bin` | Full path |
| `PIPER_CLI` | `/opt/piper/piper` | Full path |
| `PIPER_MODEL` | `/opt/piper/models/en_GB-cori-high.onnx` | Full path |
| `SILENCE_THRESHOLD` | `600` | RMS below this = silence. Lower = more sensitive |
| `AI_NAME` | `Reception` | Display name in peer list |
| `PORT` | `3000` | Listening port |
| `TURN_URL` | `turn:my-turn.example.com:3478` | Optional, see networking section |

---

## Run locally

```bash
npm start
# → https://localhost:3000
# → https://192.168.20.XX:3000  (LAN address)
```

On first visit accept the self-signed certificate warning (local dev only).

---

## Process management with pm2 (recommended)

pm2 keeps the server running after disconnects, auto-restarts on crash, and survives reboots.

```bash
# Install pm2
npm install -g pm2

# Start the server
cd /root/localai-webrtc-demo
pm2 start server.js --name localai-webrtc

# Save the process list and enable boot startup
pm2 save
pm2 startup   # follow the printed instruction to enable systemd service

# Useful commands
pm2 logs localai-webrtc        # live log tail
pm2 restart localai-webrtc     # apply .env changes
pm2 status                     # health check
```

---

## Accessing over Tailscale (Proxmox LXC)

If the server runs in an **unprivileged Proxmox LXC**, the TUN device needed by Tailscale is not exposed by default. Add these two lines to the LXC config on the Proxmox host before starting Tailscale:

```bash
# /etc/pve/lxc/<VMID>.conf  — add to the top (main) section, not inside a snapshot block
lxc.cgroup2.devices.allow: c 10:200 rwm
lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
```

Then restart the LXC and install Tailscale normally:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up
```

Once connected, the app is reachable at `https://<tailscale-ip>:3000` from any device on your Tailscale network.

---

## Deploying publicly (Cloudflare Tunnel)

This is the recommended approach — no port forwarding, free, works behind any NAT.

### 1. Install cloudflared on the LXC

```bash
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 \
  -o /usr/local/bin/cloudflared
chmod +x /usr/local/bin/cloudflared
```

### 2. Authenticate and create a tunnel

```bash
cloudflared tunnel login
cloudflared tunnel create walkie
```

### 3. Create the config file

```yaml
# /etc/cloudflared/config.yml
tunnel: walkie
credentials-file: /root/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: walkie.yourdomain.com
    service: http://localhost:3000
  - service: http_status:404
```

### 4. Add a CNAME in your Cloudflare DNS

Point `walkie.yourdomain.com` → `<tunnel-id>.cfargotunnel.com`

### 5. Run the tunnel

```bash
cloudflared tunnel run walkie
# or install as a service:
cloudflared service install
systemctl start cloudflared
```

### 6. Start the server in production mode

```bash
NODE_ENV=production npm start
```

The app is now live at `https://walkie.yourdomain.com`.

---

## Networking: WebRTC media (UDP)

Cloudflare Tunnel handles the HTTPS/WebSocket signalling (TCP) but **WebRTC audio travels directly between the browser and the server over UDP**. This means:

### Option A — Open UDP ports on your router (simplest if you have a static IP)

Forward UDP `49152–65535` from your router to the Proxmox server's IP. The server's STUN-discovered public address will be included in ICE candidates and WebRTC will work directly.

### Option B — Self-hosted TURN server (recommended if behind strict NAT)

Install **coturn** on a cheap VPS ($5/mo) that has a public IP:

```bash
apt-get install -y coturn
```

`/etc/turnserver.conf`:
```
listening-port=3478
fingerprint
lt-cred-mech
use-auth-secret
static-auth-secret=CHANGE_ME_STRONG_SECRET
realm=turn.yourdomain.com
total-quota=100
bps-capacity=0
stale-nonce
no-multicast-peers
```

Then set in your `.env`:
```
TURN_URL=turn:turn.yourdomain.com:3478
TURN_USERNAME=walkie
TURN_CREDENTIAL=CHANGE_ME_STRONG_SECRET
```

### Option C — Free TURN (metered.ca, for testing only)

Sign up at https://dashboard.metered.ca/auth/signup for a free API key, add TURN credentials to `.env`.

---

## Tuning tips

### Whisper takes too long
- Use a smaller model: `ggml-tiny.en.bin` is ~39 MB and fast enough for short phrases.
- The base model (`ggml-base.en.bin`) is a good balance.

### Silence detection triggers too early/late
- Adjust `SILENCE_THRESHOLD` in `.env`. Start at 600 and tune upward if it triggers on background noise.
- Default silence gap is 1.4 s. Edit `SILENCE_DURATION_MS` in `ai-peer.js` if needed.

### Piper output sounds robotic
- Try a different voice model. en_US-ryan-high.onnx is good for natural speech.
- Models are at https://huggingface.co/rhasspy/piper-voices/tree/main

### Ollama responses are slow
- Try `gemma4:latest` (default) or `qwen2.5:1.5b` for faster responses on lower-spec hardware.
- The `num_predict: 150` cap in `ai-peer.js` helps keep it snappy.

---

## Debugging

```bash
# Watch live logs (if using pm2)
pm2 logs localai-webrtc

# Check Ollama is reachable from the server LXC
curl http://192.168.20.24:11434/api/tags

# Test Whisper manually
./build/bin/whisper-cli -m models/ggml-base.en.bin -f test.wav -nt

# Test Piper manually
echo "Hello from the receptionist" | ./piper --model models/en_GB-cori-high.onnx --output_file /tmp/test.wav
aplay /tmp/test.wav   # or: ffplay /tmp/test.wav
```

The server logs every step of the pipeline — look for these in pm2 logs to pinpoint failures:
- `[Name] transcript: "..."` — Whisper output
- `[Name] Ollama HTTP 200` / `Ollama raw response:` — LLM call result
- `[Name] Ollama returned no message field` — model returned unexpected JSON
- `[Name] pipeline error:` — unhandled exception with stack trace

---

## Original demo

The original peer-to-peer demo is at [starship-droid/webrtc-demo](https://github.com/starship-droid/webrtc-demo).