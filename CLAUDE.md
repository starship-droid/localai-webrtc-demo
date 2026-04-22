# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install          # Install dependencies
npm start            # Production server (node server.js)
npm run dev          # Development server (NODE_ENV=development)
```

No test suite or linter is configured.

For production deployment with PM2:
```bash
pm2 start server.js --name localai-webrtc
pm2 logs localai-webrtc
pm2 restart localai-webrtc   # Required to apply .env changes
```

## Architecture

This is a WebRTC voice application where a server-side AI acts as a receptionist: it answers calls, transcribes speech, queries an LLM, speaks responses, and optionally routes the caller to another connected peer.

### Key files

- **server.js** — Express + WebSocket signaling server. Maintains a peer registry of connected browsers and routes WebRTC signaling messages (offer/answer/ICE). When a browser sends `ai-connect`, it instantiates an `AIPeer` for that caller.
- **ai-peer.js** — The AI call handler. `AIPeer` manages sessions; `AICallSession` runs the full state machine per call.
- **wav-utils.js** — Audio utilities: PCM↔WAV, linear resampling (48 kHz ↔ 16 kHz), RMS energy calculation.
- **public/index.html** — Single-page frontend; no framework, no build step.

### AI call pipeline (inside `AICallSession`)

1. **Voice Activity Detection** — incoming WebRTC audio is buffered; RMS energy is compared against `SILENCE_THRESHOLD`. A 500 ms silence gap (or 28 s max) triggers processing.
2. **Speculative Whisper** — as soon as the first silence chunk arrives, a snapshot of the buffer is immediately sent to `whisper-cli` in the background (`_startSpeculative`). If speech resumes, the job is killed and discarded (`_cancelSpeculative`). When `_processBuffer` fires 500 ms later, Whisper has usually already finished — so the transcription wait is near-zero.
3. **LLM reasoning** — The transcript plus conversation history (last 10 turns) and the current peer list are sent to Ollama with `stream: true`. Tokens are accumulated and the response loop exits as soon as a complete valid JSON object (`action` + `message`) is detected, without waiting for the stream to fully close.
4. **TTS** — Each `AICallSession` keeps a persistent `piper` subprocess alive (`_spawnPiper`). Text is written to its stdin and raw 16-bit PCM is read back from stdout (no temp files). The response is resampled to 48 kHz and injected into the WebRTC audio track. A subprocess fallback exists if the persistent process is unavailable.
5. **Routing** — If `action === "connect"`, the AI disconnects and the signaling server bridges the caller to the named peer (case-insensitive match against the peer registry).

Piper's native sample rate is read once from `<model>.onnx.json` (`audio.sample_rate`) at session start; it defaults to 22050 Hz if the sidecar file is missing.

### WebRTC signaling flow

```
Browser ──WS──> server.js ──broadcasts peer list updates
Browser ──"ai-connect"──> server.js ──> AIPeer (server-side @roamhq/wrtc)
Browser A ──offer──> server.js ──forward──> Browser B   (P2P, no media relay unless TURN is set)
```

### Configuration (`.env`)

All external service paths and tuning knobs are in `.env`. Key variables:

| Variable | Purpose |
|---|---|
| `OLLAMA_URL` / `OLLAMA_MODEL` | LLM endpoint and model name |
| `WHISPER_CLI` / `WHISPER_MODEL` | Path to whisper-cli binary and model file |
| `PIPER_CLI` / `PIPER_MODEL` | Path to piper binary and voice model |
| `SILENCE_THRESHOLD` | RMS cutoff for VAD (higher = less sensitive) |
| `AI_NAME` | Display name for the AI peer in the browser UI |
| `TURN_URL` / `STUN_URLS` | Optional TURN/STUN for NAT traversal |

### Audio resampling

The browser sends 48 kHz PCM; Whisper expects 16 kHz; Piper outputs 22.05 kHz which gets upsampled back to 48 kHz before injection. All resampling uses linear interpolation in `wav-utils.js:resample()`.

### HTTPS / TLS

In development (`NODE_ENV !== 'production'`), the server generates a self-signed cert at startup (required for browser microphone access on `localhost`). In production it runs plain HTTP, expecting a reverse proxy (Cloudflare Tunnel, nginx, etc.) to terminate TLS.
