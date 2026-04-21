"use strict";

const { RTCPeerConnection, MediaStream, nonstandard: { RTCAudioSink, RTCAudioSource } } =
  require("@roamhq/wrtc");
const { spawn }    = require("child_process");
const fs           = require("fs");
const path         = require("path");
const os           = require("os");
const fetch        = require("node-fetch");
const { writePcmToWav, readWav, resample, rms } = require("./wav-utils");

const SILENCE_DURATION_MS = 1400;
const MIN_SPEECH_MS       = 250;
const MAX_SPEECH_MS       = 28000;
const SAMPLE_RATE_IN      = 48000;
const SAMPLE_RATE_WHISPER = 16000;
const SAMPLE_RATE_OUT     = 48000;
const CHUNK_FRAMES        = 480;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function tag(name) { return `[${name}]`; }

/* ─────────────────────────────────────────────────────────── */
class AIPeer {
  constructor(config) {
    this.config   = config;
    this.sessions = new Map();
    console.log(`[AIPeer] initialised — ollama: ${config.ollamaUrl} model: ${config.ollamaModel}`);
    console.log(`[AIPeer] whisper: ${config.whisperCli}  model: ${config.whisperModel}`);
    console.log(`[AIPeer] piper:   ${config.piperCli}  model: ${config.piperModel}`);
  }

  async handleOffer(offer, fromId, fromName) {
    console.log(`[AIPeer] incoming call from "${fromName}" (${fromId})`);
    if (this.sessions.has(fromId)) {
      console.log(`[AIPeer] closing stale session for "${fromName}"`);
      this.sessions.get(fromId).close();
    }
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
    this.sampleBuf   = [];
    this.hasSpeech   = false;
    this.silTimer    = null;
    this.maxTimer    = null;
    this.isProc      = false;
    this.isSpeaking  = false;
    this.closed      = false;
    this.history     = [];
  }

  /* ── WebRTC setup ─────────────────────────────────────── */
  async start(offer) {
    console.log(`${tag(this.peerName)} WebRTC session starting`);
    this.pc = new RTCPeerConnection({ iceServers: this.config.iceServers });

    this.audioSource = new RTCAudioSource();
    const localTrack   = this.audioSource.createTrack();
    const localStream  = new MediaStream([localTrack]);
    this.pc.addTrack(localTrack, localStream);

    this.pc.ontrack = ({ track }) => {
      console.log(`${tag(this.peerName)} remote audio track received`);
      const sink  = new RTCAudioSink(track);
      sink.ondata = data => this._onAudio(data);
    };

    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        this.config.sendSignal({ type: "candidate", to: this.peerId, candidate });
      }
    };

    this.pc.onconnectionstatechange = () => {
      const s = this.pc?.connectionState;
      console.log(`${tag(this.peerName)} WebRTC connection state: ${s}`);
      if (["disconnected", "failed", "closed"].includes(s)) this.close();
    };

    await this.pc.setRemoteDescription(offer);
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.config.sendSignal({ type: "answer", to: this.peerId, answer: this.pc.localDescription });
    console.log(`${tag(this.peerName)} answer sent, greeting in 1.6s`);

    setTimeout(() => {
      if (!this.closed) {
        this._speak("Hello! I'm the receptionist. Who would you like to speak with today?");
      }
    }, 1600);
  }

  addIceCandidate(candidate) {
    if (this.pc?.remoteDescription) {
      this.pc.addIceCandidate(candidate).catch(err =>
        console.warn(`${tag(this.peerName)} addIceCandidate error: ${err.message}`)
      );
    }
  }

  /* ── Audio ingestion & VAD ───────────────────────────── */
  _onAudio(data) {
    if (this.closed || this.isSpeaking || this.isProc) return;

    const s = data.sampleRate !== SAMPLE_RATE_IN
      ? resample(data.samples, data.sampleRate, SAMPLE_RATE_IN)
      : data.samples;

    for (let i = 0; i < s.length; i++) this.sampleBuf.push(s[i]);

    const energy = rms(s);
    const thresh = this.config.silenceThresh ?? 600;

    if (energy >= thresh) {
      this.hasSpeech = true;
      if (this.silTimer) { clearTimeout(this.silTimer); this.silTimer = null; }
      if (!this.maxTimer) {
        this.maxTimer = setTimeout(() => this._processBuffer(), MAX_SPEECH_MS);
      }
    } else if (this.hasSpeech && !this.silTimer) {
      this.silTimer = setTimeout(() => this._processBuffer(), SILENCE_DURATION_MS);
    }
  }

  /* ── AI pipeline ─────────────────────────────────────── */
  async _processBuffer() {
    this._clearTimers();
    if (this.isProc || this.closed) return;

    const minSamples = SAMPLE_RATE_IN * MIN_SPEECH_MS / 1000;
    if (this.sampleBuf.length < minSamples) {
      console.log(`${tag(this.peerName)} buffer too short (${this.sampleBuf.length} samples), discarding`);
      this.sampleBuf = [];
      this.hasSpeech = false;
      return;
    }

    this.isProc = true;
    const captured = new Int16Array(this.sampleBuf);
    this.sampleBuf = [];
    this.hasSpeech = false;

    console.log(`${tag(this.peerName)} captured ${captured.length} samples — starting pipeline`);

    try {
      // 1. Write WAV for Whisper
      const whisperPcm = resample(captured, SAMPLE_RATE_IN, SAMPLE_RATE_WHISPER);
      const inWav      = path.join(os.tmpdir(), `ai_in_${Date.now()}.wav`);
      writePcmToWav(inWav, whisperPcm, SAMPLE_RATE_WHISPER);
      console.log(`${tag(this.peerName)} WAV written to ${inWav} (${whisperPcm.length} samples @ 16kHz)`);

      // 2. Transcribe
      console.log(`${tag(this.peerName)} running Whisper...`);
      const transcript = await this._transcribe(inWav);
      fs.unlink(inWav, () => {});
      console.log(`${tag(this.peerName)} transcript: "${transcript}"`);

      if (!transcript.trim()) {
        console.log(`${tag(this.peerName)} empty transcript, skipping`);
        this.isProc = false;
        return;
      }
      if (this.closed) { this.isProc = false; return; }

      // 3. LLM reasoning
      console.log(`${tag(this.peerName)} sending to Ollama (${this.config.ollamaModel})...`);
      const result = await this._reason(transcript);
      console.log(`${tag(this.peerName)} Ollama result:`, JSON.stringify(result));

      if (!result.message) {
        console.warn(`${tag(this.peerName)} Ollama returned no message field — raw result was: ${JSON.stringify(result)}`);
      }

      if (this.closed) { this.isProc = false; return; }

      // 4. Speak
      const reply = result.message || "Sorry, I didn't catch that.";
      console.log(`${tag(this.peerName)} speaking: "${reply}"`);
      await this._speak(reply);

      // 5. Handle connect action
      if (result.action === "connect" && result.target && !this.closed) {
        console.log(`${tag(this.peerName)} connect action → target: "${result.target}"`);
        this.config.sendEvent({ type: "ai-connect", from: this.peerId, targetName: result.target });
      }
    } catch (err) {
      console.error(`${tag(this.peerName)} pipeline error: ${err.message}`, err.stack);
      if (!this.closed) await this._speak("Sorry, I ran into a technical issue. Please try again.").catch(() => {});
    }

    this.isProc = false;
  }

  /* ── Whisper transcription ───────────────────────────── */
  _transcribe(wavPath) {
    return new Promise((resolve, reject) => {
      const txtPath = wavPath + ".txt";
      try { fs.unlinkSync(txtPath); } catch {}

      const args = [
        "-m", this.config.whisperModel,
        "-f", wavPath,
        "-otxt",
        "-nt",
        "-l", "en",
        "--no-prints",
      ];

      console.log(`${tag(this.peerName)} whisper cmd: ${this.config.whisperCli} ${args.join(" ")}`);

      const proc = spawn(this.config.whisperCli, args, { stdio: ["ignore", "pipe", "pipe"] });

      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", d => { stdout += d.toString(); });
      proc.stderr.on("data", d => { stderr += d.toString(); });

      proc.on("error", err => {
        console.error(`${tag(this.peerName)} whisper spawn error: ${err.message}`);
        reject(err);
      });

      proc.on("close", code => {
        if (code !== 0) {
          console.error(`${tag(this.peerName)} whisper exited with code ${code}`);
          if (stderr) console.error(`${tag(this.peerName)} whisper stderr: ${stderr.slice(0, 500)}`);
        }
        if (fs.existsSync(txtPath)) {
          const raw  = fs.readFileSync(txtPath, "utf8");
          fs.unlink(txtPath, () => {});
          const text = raw
            .replace(/\[BLANK_AUDIO\]/gi, "")
            .replace(/\[.*?\]/g, "")
            .replace(/\(.*?\)/g, "")
            .trim();
          resolve(text);
        } else {
          console.warn(`${tag(this.peerName)} whisper txt file not found, falling back to stdout`);
          resolve(stdout.replace(/\[.*?\]/g, "").trim());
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
    let httpStatus = null;
    try {
      const url = `${this.config.ollamaUrl}/api/chat`;
      console.log(`${tag(this.peerName)} POST ${url} model=${this.config.ollamaModel}`);

      const res = await fetch(url, {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model:    this.config.ollamaModel,
          messages: [{ role: "system", content: systemMsg }, ...this.history],
          stream:   false,
          format:   "json",
          options:  { temperature: 0.25, num_predict: 150 },
        }),
        signal: AbortSignal.timeout(15_000),
      });

      httpStatus = res.status;
      console.log(`${tag(this.peerName)} Ollama HTTP ${httpStatus}`);

      const data = await res.json();

      if (!res.ok) {
        console.error(`${tag(this.peerName)} Ollama error response:`, JSON.stringify(data));
        return { action: "chat", message: "I'm having trouble reaching my brain right now. Please try again." };
      }

      raw = data.message?.content ?? data.response ?? "";
      console.log(`${tag(this.peerName)} Ollama raw response: ${raw}`);

      if (!raw) {
        console.error(`${tag(this.peerName)} Ollama returned empty content. Full data:`, JSON.stringify(data));
        return { action: "chat", message: "I got an empty response from my brain. Please try again." };
      }
    } catch (err) {
      console.error(`${tag(this.peerName)} Ollama fetch error (HTTP ${httpStatus}): ${err.message}`);
      return { action: "chat", message: "I'm having trouble connecting to my brain. Please try again in a moment." };
    }

    this.history.push({ role: "assistant", content: raw });

    try {
      return JSON.parse(raw);
    } catch {
      console.warn(`${tag(this.peerName)} Ollama response not valid JSON, attempting extraction. Raw: ${raw}`);
      const m = raw.match(/\{[\s\S]*?\}/);
      if (m) {
        try { return JSON.parse(m[0]); } catch {}
      }
      console.warn(`${tag(this.peerName)} JSON extraction failed, treating as plain text`);
      return { action: "chat", message: raw.replace(/[{}"]/g, "").trim().slice(0, 200) };
    }
  }

  /* ── Piper TTS + audio injection ────────────────────── */
  async _speak(text) {
    if (this.closed) return;
    this.isSpeaking = true;
    const outWav    = path.join(os.tmpdir(), `ai_out_${Date.now()}.wav`);

    console.log(`${tag(this.peerName)} piper generating audio for: "${text.slice(0, 80)}"`);

    try {
      await new Promise((resolve, reject) => {
        const proc = spawn(this.config.piperCli, [
          "--model",       this.config.piperModel,
          "--output_file", outWav,
        ], { stdio: ["pipe", "ignore", "pipe"] });

        let stderr = "";
        proc.stderr.on("data", d => { stderr += d.toString(); });

        proc.stdin.write(text);
        proc.stdin.end();
        proc.on("error", err => {
          console.error(`${tag(this.peerName)} piper spawn error: ${err.message}`);
          reject(err);
        });
        proc.on("close", code => {
          if (code !== 0) {
            console.error(`${tag(this.peerName)} piper exited ${code}. stderr: ${stderr.slice(0, 300)}`);
            reject(new Error(`piper exited ${code}`));
          } else {
            console.log(`${tag(this.peerName)} piper done → ${outWav}`);
            resolve();
          }
        });
      });

      if (!fs.existsSync(outWav) || this.closed) return;

      const { samples, sampleRate } = readWav(outWav);
      console.log(`${tag(this.peerName)} injecting audio: ${samples.length} samples @ ${sampleRate}Hz`);
      const out48 = resample(samples, sampleRate, SAMPLE_RATE_OUT);

      for (let i = 0; i < out48.length && !this.closed; i += CHUNK_FRAMES) {
        const chunk  = out48.slice(i, Math.min(i + CHUNK_FRAMES, out48.length));
        const padded = new Int16Array(CHUNK_FRAMES);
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
      console.log(`${tag(this.peerName)} audio injection complete`);
    } catch (err) {
      console.error(`${tag(this.peerName)} speak error: ${err.message}`);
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
