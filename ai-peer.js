"use strict";
/**
 * ai-peer.js
 *
 * Manages server-side WebRTC sessions where the AI acts as a caller.
 * Each incoming call to the AI ID creates an AICallSession that:
 *   1. Accepts the WebRTC offer via @roamhq/wrtc
 *   2. Receives PCM audio, runs silence-based VAD
 *   3. Transcribes speech with Whisper CLI
 *   4. Gets a JSON response from Ollama (receptionist role)
 *   5. Synthesises audio with Piper CLI
 *   6. Sends audio back to the browser via RTCAudioSource
 *
 * Config object expected by AIPeer constructor:
 *   whisperCli     - path to whisper-cli binary
 *   whisperModel   - path to .bin model file
 *   piperCli       - path to piper binary
 *   piperModel     - path to .onnx voice model
 *   ollamaUrl      - e.g. "http://192.168.20.24:11434"
 *   ollamaModel    - e.g. "gemma3:4b"
 *   silenceThresh  - RMS below this = silence (default 600)
 *   iceServers     - array of RTCIceServer objects
 *   getPeers       - () => [{id, name}] — all connected human peers
 *   sendSignal     - (msg) => void — send WS message to a client
 *   sendEvent      - (event) => void — handle ai-connect etc.
 */

const { RTCPeerConnection, MediaStream, nonstandard: { RTCAudioSink, RTCAudioSource } } =
  require("@roamhq/wrtc");
const { spawn }    = require("child_process");
const fs           = require("fs");
const path         = require("path");
const os           = require("os");
const fetch        = require("node-fetch");
const { writePcmToWav, readWav, resample, rms } = require("./wav-utils");

const SILENCE_DURATION_MS = 1400; // ms of quiet before we process the buffer
const MIN_SPEECH_MS       = 250;  // ignore clips shorter than this
const MAX_SPEECH_MS       = 28000; // hard cap to avoid runaway buffers
const SAMPLE_RATE_IN      = 48000; // WebRTC delivers 48 kHz
const SAMPLE_RATE_WHISPER = 16000; // Whisper wants 16 kHz
const SAMPLE_RATE_OUT     = 48000; // RTCAudioSource expects 48 kHz
const CHUNK_FRAMES        = 480;   // 10 ms at 48 kHz

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* ─────────────────────────────────────────────────────────── */
class AIPeer {
  constructor(config) {
    this.config   = config;
    this.sessions = new Map(); // peerId → AICallSession
  }

  async handleOffer(offer, fromId, fromName) {
    // One session per peer; close any stale one first
    if (this.sessions.has(fromId)) this.sessions.get(fromId).close();
    const session = new AICallSession(fromId, fromName, this.config);
    this.sessions.set(fromId, session);
    await session.start(offer);
  }

  addIceCandidate(fromId, candidate) {
    this.sessions.get(fromId)?.addIceCandidate(candidate);
  }

  hangup(fromId) {
    if (this.sessions.has(fromId)) {
      this.sessions.get(fromId).close();
      this.sessions.delete(fromId);
    }
  }

  closeAll() {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}

/* ─────────────────────────────────────────────────────────── */
class AICallSession {
  constructor(peerId, peerName, config) {
    this.peerId      = peerId;
    this.peerName    = peerName;
    this.config      = config;
    this.pc          = null;
    this.audioSource = null;
    this.sampleBuf   = [];   // Int16 samples at 48 kHz
    this.hasSpeech   = false;
    this.silTimer    = null;
    this.maxTimer    = null;
    this.isProc      = false; // currently running the AI pipeline
    this.isSpeaking  = false; // currently injecting TTS audio
    this.closed      = false;
    this.history     = [];    // Ollama conversation history
  }

  /* ── WebRTC setup ─────────────────────────────────────── */
  async start(offer) {
    this.pc = new RTCPeerConnection({ iceServers: this.config.iceServers });

    this.audioSource = new RTCAudioSource();
    const localTrack   = this.audioSource.createTrack();
    const localStream  = new MediaStream([localTrack]);
    this.pc.addTrack(localTrack, localStream);

    this.pc.ontrack = ({ track }) => {
      const sink    = new RTCAudioSink(track);
      sink.ondata   = data => this._onAudio(data);
    };

    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        this.config.sendSignal({ type: "candidate", to: this.peerId, candidate });
      }
    };

    this.pc.onconnectionstatechange = () => {
      const s = this.pc?.connectionState;
      if (["disconnected", "failed", "closed"].includes(s)) this.close();
    };

    await this.pc.setRemoteDescription(offer);
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);

    this.config.sendSignal({
      type: "answer",
      to:   this.peerId,
      answer: this.pc.localDescription,
    });

    // Greet after a short settling delay
    setTimeout(() => {
      if (!this.closed) {
        this._speak("Hello! I'm the receptionist. Who would you like to speak with today?");
      }
    }, 1600);
  }

  addIceCandidate(candidate) {
    if (this.pc?.remoteDescription) {
      this.pc.addIceCandidate(candidate).catch(() => {});
    }
  }

  /* ── Audio ingestion & VAD ───────────────────────────── */
  _onAudio(data) {
    if (this.closed || this.isSpeaking || this.isProc) return;

    // Resample if the browser sends at a different rate (rare but possible)
    const s = data.sampleRate !== SAMPLE_RATE_IN
      ? resample(data.samples, data.sampleRate, SAMPLE_RATE_IN)
      : data.samples;

    for (let i = 0; i < s.length; i++) this.sampleBuf.push(s[i]);

    const energy = rms(s);
    const thresh = this.config.silenceThresh ?? 600;

    if (energy >= thresh) {
      // Active speech — reset silence timer
      this.hasSpeech = true;
      if (this.silTimer) { clearTimeout(this.silTimer); this.silTimer = null; }

      // Hard cap: if we've been recording for too long, cut it off
      if (!this.maxTimer) {
        this.maxTimer = setTimeout(() => this._processBuffer(), MAX_SPEECH_MS);
      }
    } else if (this.hasSpeech && !this.silTimer) {
      // Silence after speech — start countdown
      this.silTimer = setTimeout(() => this._processBuffer(), SILENCE_DURATION_MS);
    }
  }

  /* ── AI pipeline ─────────────────────────────────────── */
  async _processBuffer() {
    this._clearTimers();
    if (this.isProc || this.closed) return;

    const minSamples = SAMPLE_RATE_IN * MIN_SPEECH_MS / 1000;
    if (this.sampleBuf.length < minSamples) {
      this.sampleBuf = [];
      this.hasSpeech = false;
      return;
    }

    this.isProc = true;
    const captured = new Int16Array(this.sampleBuf);
    this.sampleBuf = [];
    this.hasSpeech = false;

    try {
      // 1. Resample to Whisper's preferred rate and write WAV
      const whisperPcm = resample(captured, SAMPLE_RATE_IN, SAMPLE_RATE_WHISPER);
      const inWav      = path.join(os.tmpdir(), `ai_in_${Date.now()}.wav`);
      writePcmToWav(inWav, whisperPcm, SAMPLE_RATE_WHISPER);

      // 2. Transcribe
      const transcript = await this._transcribe(inWav);
      fs.unlink(inWav, () => {});
      console.log(`[${this.peerName}] said: "${transcript}"`);

      if (!transcript.trim() || this.closed) { this.isProc = false; return; }

      // 3. LLM reasoning
      const result = await this._reason(transcript);
      console.log(`[AI → ${this.peerName}]`, JSON.stringify(result));

      if (this.closed) { this.isProc = false; return; }

      // 4. Speak the response
      await this._speak(result.message || "Sorry, I didn't catch that.");

      // 5. Handle connect action AFTER speaking
      if (result.action === "connect" && result.target && !this.closed) {
        this.config.sendEvent({
          type:       "ai-connect",
          from:       this.peerId,
          targetName: result.target,
        });
      }
    } catch (err) {
      console.error("[AIPeer] pipeline error:", err.message);
      if (!this.closed) await this._speak("Sorry, I ran into a technical issue. Please try again.").catch(() => {});
    }

    this.isProc = false;
  }

  /* ── Whisper transcription ───────────────────────────── */
  _transcribe(wavPath) {
    return new Promise((resolve, reject) => {
      const txtPath = wavPath + ".txt";

      // Try to remove any stale txt file first
      try { fs.unlinkSync(txtPath); } catch {}

      const args = [
        "-m", this.config.whisperModel,
        "-f", wavPath,
        "-otxt",          // write transcript to <wavPath>.txt
        "-nt",            // no timestamps in output
        "-l", "en",       // language
        "--no-prints",    // suppress progress bars (whisper.cpp ≥ 1.7)
      ];

      const proc = spawn(this.config.whisperCli, args, {
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      proc.stdout.on("data", d => { stdout += d.toString(); });
      // stderr intentionally ignored (progress bars etc.)

      proc.on("error", reject);
      proc.on("close", () => {
        // Prefer the .txt file output (more reliable than stdout)
        if (fs.existsSync(txtPath)) {
          const raw  = fs.readFileSync(txtPath, "utf8");
          fs.unlink(txtPath, () => {});
          const text = raw
            .replace(/\[BLANK_AUDIO\]/gi, "")
            .replace(/\[.*?\]/g, "")   // remove [timestamps], [noise] etc.
            .replace(/\(.*?\)/g, "")   // remove (noise) markers
            .trim();
          resolve(text);
        } else {
          // Fallback: parse stdout
          const text = stdout
            .replace(/\[.*?\]/g, "")
            .trim();
          resolve(text);
        }
      });
    });
  }

  /* ── Ollama reasoning ───────────────────────────────── */
  async _reason(userText) {
    const peers     = this.config.getPeers().filter(p => p.id !== "ai");
    const peerList  = peers.map(p => p.name).join(", ") || "nobody else right now";
    const systemMsg = [
      `You are a concise voice receptionist AI. Speak in plain, spoken English — no markdown.`,
      ``,
      `Currently connected callers: ${peerList}`,
      `You are speaking with: ${this.peerName}`,
      ``,
      `Rules:`,
      `- If the caller wants to be connected to someone who IS in the list, respond ONLY with valid JSON:`,
      `  {"action":"connect","target":"<exact name from list>","message":"<spoken confirmation, 1 sentence>"}`,
      `- If the person is NOT in the list or the request is invalid, respond ONLY with:`,
      `  {"action":"chat","message":"<friendly explanation, 1-2 sentences>"}`,
      `- For greetings, questions, or anything else:`,
      `  {"action":"chat","message":"<your spoken reply, max 2 sentences>"}`,
      `- Never make up people. Never connect to someone not in the list.`,
      `- Keep all message values brief — they will be read aloud immediately.`,
    ].join("\n");

    this.history.push({ role: "user", content: userText });
    if (this.history.length > 10) this.history = this.history.slice(-10);

    let raw = "";
    try {
      const res  = await fetch(`${this.config.ollamaUrl}/api/chat`, {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model:    this.config.ollamaModel,
          messages: [
            { role: "system", content: systemMsg },
            ...this.history,
          ],
          stream:  false,
          format:  "json",
          options: { temperature: 0.25, num_predict: 150 },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await res.json();
      raw        = data.message?.content ?? data.response ?? "{}";
    } catch (err) {
      console.error("[AIPeer] Ollama error:", err.message);
      return { action: "chat", message: "I'm having trouble connecting to my brain. Please try again in a moment." };
    }

    this.history.push({ role: "assistant", content: raw });

    // Parse JSON — be lenient
    try {
      return JSON.parse(raw);
    } catch {
      const m = raw.match(/\{[\s\S]*?\}/);
      if (m) { try { return JSON.parse(m[0]); } catch {} }
      // Strip all braces/quotes and treat as plain text
      return { action: "chat", message: raw.replace(/[{}"]/g, "").trim().slice(0, 200) };
    }
  }

  /* ── Piper TTS + audio injection ────────────────────── */
  async _speak(text) {
    if (this.closed) return;
    this.isSpeaking = true;
    const outWav    = path.join(os.tmpdir(), `ai_out_${Date.now()}.wav`);

    try {
      // Generate speech
      await new Promise((resolve, reject) => {
        const proc = spawn(this.config.piperCli, [
          "--model",       this.config.piperModel,
          "--output_file", outWav,
        ], { stdio: ["pipe", "ignore", "pipe"] });
        proc.stdin.write(text);
        proc.stdin.end();
        proc.on("error",  reject);
        proc.on("close",  code =>
          code === 0 ? resolve() : reject(new Error(`piper exited ${code}`))
        );
      });

      if (!fs.existsSync(outWav) || this.closed) return;

      // Read WAV and resample to WebRTC rate
      const { samples, sampleRate } = readWav(outWav);
      const out48 = resample(samples, sampleRate, SAMPLE_RATE_OUT);

      // Inject at real-time pace (10 ms chunks)
      for (let i = 0; i < out48.length && !this.closed; i += CHUNK_FRAMES) {
        const chunk  = out48.slice(i, Math.min(i + CHUNK_FRAMES, out48.length));
        const padded = new Int16Array(CHUNK_FRAMES); // zero-pad last chunk
        padded.set(chunk);
        this.audioSource.onData({
          samples:        padded,
          sampleRate:     SAMPLE_RATE_OUT,
          bitsPerSample:  16,
          channelCount:   1,
          numberOfFrames: CHUNK_FRAMES,
        });
        await sleep(10);
      }
    } catch (err) {
      console.error("[AIPeer] speak error:", err.message);
    } finally {
      fs.unlink(outWav, () => {});
      this.isSpeaking = false;
    }
  }

  /* ── Cleanup ─────────────────────────────────────────── */
  _clearTimers() {
    if (this.silTimer) { clearTimeout(this.silTimer); this.silTimer = null; }
    if (this.maxTimer) { clearTimeout(this.maxTimer); this.maxTimer = null; }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._clearTimers();
    if (this.pc) { this.pc.close(); this.pc = null; }
    console.log(`[AIPeer] session closed for "${this.peerName}"`);
  }
}

module.exports = AIPeer;
