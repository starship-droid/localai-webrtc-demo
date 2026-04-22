"use strict";

const { RTCPeerConnection, MediaStream, nonstandard: { RTCAudioSink, RTCAudioSource } } =
  require("@roamhq/wrtc");
const { spawn }    = require("child_process");
const fs           = require("fs");
const path         = require("path");
const os           = require("os");
const fetch        = require("node-fetch");
const { writePcmToWav, readWav, resample, rms } = require("./wav-utils");

const SILENCE_DURATION_MS = 500;
const MIN_SPEECH_MS       = 250;
const MAX_SPEECH_MS       = 28000;
const SAMPLE_RATE_IN      = 48000;
const SAMPLE_RATE_WHISPER = 16000;
const SAMPLE_RATE_OUT     = 48000;
const CHUNK_FRAMES        = 480;

// Played immediately after transcription while Ollama + Piper run in parallel.
// Phrased as single short sentences so Piper generates them quickly.
const FILLER_PHRASES = [
  "Hmm, one moment.",
  "Let me check.",
  "Sure, one second.",
  "Mm, let me see.",
  "One moment please.",
];

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function tag(name)  { return `[${name}]`; }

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
    // Speculative Whisper
    this.specProc    = null;
    this.specPromise = null;
    this.specWavPath = null;
    // Persistent Piper
    this.piperProc       = null;
    this.piperSampleRate = 22050;
    // Serial audio queue — ensures filler and response never overlap
    this.fillerAudio   = [];   // pre-generated Int16Array clips at 48 kHz
    this._audioQueue   = [];   // { samples: Int16Array, resolve: fn }
    this._queueRunning = false;
  }

  /* ── WebRTC setup ─────────────────────────────────────── */
  async start(offer) {
    console.log(`${tag(this.peerName)} WebRTC session starting`);

    // Read Piper model's native sample rate from its .json sidecar
    try {
      const cfg = JSON.parse(fs.readFileSync(this.config.piperModel + ".json", "utf8"));
      this.piperSampleRate = cfg.audio?.sample_rate || 22050;
      console.log(`${tag(this.peerName)} piper sample rate: ${this.piperSampleRate}Hz`);
    } catch {
      console.log(`${tag(this.peerName)} piper config not found, assuming ${this.piperSampleRate}Hz`);
    }

    this._spawnPiper();
    // Pre-generate filler clips after Piper has had a moment to start
    setTimeout(() => { if (!this.closed) this._pregenFillers(); }, 400);

    this.pc = new RTCPeerConnection({ iceServers: this.config.iceServers });

    this.audioSource = new RTCAudioSource();
    const localTrack  = this.audioSource.createTrack();
    const localStream = new MediaStream([localTrack]);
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

  /* ── Persistent Piper process ────────────────────────── */
  _spawnPiper() {
    if (this.closed) return;
    const proc = spawn(this.config.piperCli, [
      "--model",       this.config.piperModel,
      "--output-raw",
    ], { stdio: ["pipe", "pipe", "pipe"] });

    proc.stderr.on("data", () => {});
    proc.on("error", err => console.error(`${tag(this.peerName)} piper error: ${err.message}`));
    proc.on("close", () => {
      this.piperProc = null;
      if (!this.closed) {
        console.log(`${tag(this.peerName)} piper exited, respawning in 200ms`);
        setTimeout(() => this._spawnPiper(), 200);
      }
    });

    this.piperProc = proc;
    console.log(`${tag(this.peerName)} piper process spawned (pid ${proc.pid})`);
  }

  /* ── Filler pre-generation ───────────────────────────── */
  async _pregenFillers() {
    console.log(`${tag(this.peerName)} pre-generating ${FILLER_PHRASES.length} filler clips...`);
    const generated = [];
    for (const phrase of FILLER_PHRASES) {
      try {
        const audio = await this._generateTTSAudio(phrase);
        if (audio) generated.push(audio);
      } catch (err) {
        console.warn(`${tag(this.peerName)} filler pregen failed for "${phrase}": ${err.message}`);
      }
    }
    this.fillerAudio = generated;
    console.log(`${tag(this.peerName)} pre-generated ${generated.length}/${FILLER_PHRASES.length} filler clips`);
  }

  /* ── Serial audio queue ──────────────────────────────── */

  // Enqueue a clip; returns a Promise that resolves when the clip finishes playing.
  _queueAudio(samples48k) {
    return new Promise(resolve => {
      this._audioQueue.push({ samples: samples48k, resolve });
      if (!this._queueRunning) this._runQueue();
    });
  }

  async _runQueue() {
    this._queueRunning = true;
    this.isSpeaking    = true;
    while (this._audioQueue.length > 0 && !this.closed) {
      const { samples, resolve } = this._audioQueue.shift();
      for (let i = 0; i < samples.length && !this.closed; i += CHUNK_FRAMES) {
        const chunk  = samples.slice(i, Math.min(i + CHUNK_FRAMES, samples.length));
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
      resolve();
    }
    this.isSpeaking    = false;
    this._queueRunning = false;
  }

  // Enqueue a random pre-generated filler clip (non-blocking — caller does not await).
  _playFiller() {
    if (this.fillerAudio.length === 0) return;
    const clip = this.fillerAudio[Math.floor(Math.random() * this.fillerAudio.length)];
    this._queueAudio(clip); // intentionally not awaited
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
      if (this.silTimer) {
        clearTimeout(this.silTimer);
        this.silTimer = null;
        this._cancelSpeculative();
      }
      if (!this.maxTimer) {
        this.maxTimer = setTimeout(() => this._processBuffer(), MAX_SPEECH_MS);
      }
    } else if (this.hasSpeech && !this.silTimer) {
      this.silTimer = setTimeout(() => this._processBuffer(), SILENCE_DURATION_MS);
      this._startSpeculative();
    }
  }

  /* ── Speculative Whisper ─────────────────────────────── */
  _startSpeculative() {
    const minSamples = SAMPLE_RATE_IN * MIN_SPEECH_MS / 1000;
    if (this.sampleBuf.length < minSamples) return;

    const snapshot   = new Int16Array(this.sampleBuf);
    const whisperPcm = resample(snapshot, SAMPLE_RATE_IN, SAMPLE_RATE_WHISPER);
    const wavPath    = path.join(os.tmpdir(), `ai_spec_${Date.now()}.wav`);
    writePcmToWav(wavPath, whisperPcm, SAMPLE_RATE_WHISPER);
    this.specWavPath = wavPath;

    console.log(`${tag(this.peerName)} speculative whisper started (${snapshot.length} samples)`);
    const { promise, proc } = this._transcribeRaw(wavPath);
    this.specProc = proc;

    let resolve;
    this.specPromise = new Promise(r => { resolve = r; });
    promise
      .then(text => { this.specProc = null; resolve(text); })
      .catch(()  => { this.specProc = null; resolve(null); });
  }

  _cancelSpeculative() {
    if (this.specProc) {
      try { this.specProc.kill(); } catch {}
      this.specProc = null;
      console.log(`${tag(this.peerName)} speculative whisper cancelled`);
    }
    if (this.specWavPath) {
      fs.unlink(this.specWavPath, () => {});
      this.specWavPath = null;
    }
    this.specPromise = null;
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
      this._cancelSpeculative();
      return;
    }

    this.isProc = true;
    const captured = new Int16Array(this.sampleBuf);
    this.sampleBuf = [];
    this.hasSpeech = false;

    console.log(`${tag(this.peerName)} captured ${captured.length} samples — starting pipeline`);

    try {
      // 1. Transcribe — prefer speculative result (ran during silence gap)
      let transcript = null;
      if (this.specPromise) {
        const specP   = this.specPromise;
        const specWav = this.specWavPath;
        this.specPromise = null;
        this.specWavPath = null;
        console.log(`${tag(this.peerName)} awaiting speculative whisper...`);
        transcript = await specP;
        fs.unlink(specWav || "", () => {});
        if (transcript?.trim()) {
          console.log(`${tag(this.peerName)} speculative transcript: "${transcript}"`);
        } else {
          transcript = null;
        }
      }
      if (!transcript) {
        const whisperPcm = resample(captured, SAMPLE_RATE_IN, SAMPLE_RATE_WHISPER);
        const inWav      = path.join(os.tmpdir(), `ai_in_${Date.now()}.wav`);
        writePcmToWav(inWav, whisperPcm, SAMPLE_RATE_WHISPER);
        console.log(`${tag(this.peerName)} running whisper...`);
        transcript = await this._transcribe(inWav);
        fs.unlink(inWav, () => {});
        console.log(`${tag(this.peerName)} transcript: "${transcript}"`);
      }

      if (!transcript.trim()) {
        console.log(`${tag(this.peerName)} empty transcript, skipping`);
        this.isProc = false;
        return;
      }
      if (this.closed) { this.isProc = false; return; }

      // 2. Play a filler immediately — it runs concurrently while Ollama + Piper work below.
      //    The serial audio queue ensures the response is automatically held until filler ends.
      this._playFiller();

      // 3. LLM reasoning (streaming)
      console.log(`${tag(this.peerName)} sending to Ollama (${this.config.ollamaModel})...`);
      const result = await this._reason(transcript);
      console.log(`${tag(this.peerName)} Ollama result:`, JSON.stringify(result));

      if (!result.message) {
        console.warn(`${tag(this.peerName)} Ollama returned no message field`);
      }
      if (this.closed) { this.isProc = false; return; }

      // 4. Generate TTS audio (still concurrent with filler if it's still playing)
      const reply    = result.message || "Sorry, I didn't catch that.";
      const ttsAudio = await this._generateTTSAudio(reply);
      console.log(`${tag(this.peerName)} speaking: "${reply}"`);

      // 5. Enqueue response — queue serialises it after the filler automatically
      if (ttsAudio && !this.closed) await this._queueAudio(ttsAudio);

      // 6. Handle connect action
      if (result.action === "connect" && result.target && !this.closed) {
        console.log(`${tag(this.peerName)} connect action → target: "${result.target}"`);
        this.config.sendEvent({ type: "ai-connect", from: this.peerId, targetName: result.target });
      }
    } catch (err) {
      console.error(`${tag(this.peerName)} pipeline error: ${err.message}`, err.stack);
      if (!this.closed) {
        const errAudio = await this._generateTTSAudio("Sorry, I ran into a technical issue. Please try again.").catch(() => null);
        if (errAudio) await this._queueAudio(errAudio).catch(() => {});
      }
    }

    this.isProc = false;
  }

  /* ── Whisper transcription ───────────────────────────── */
  _transcribeRaw(wavPath) {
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

    const promise = new Promise((resolve, reject) => {
      proc.on("error", err => {
        console.error(`${tag(this.peerName)} whisper spawn error: ${err.message}`);
        reject(err);
      });
      proc.on("close", code => {
        if (code === null) { resolve(""); return; } // killed
        if (code !== 0) {
          console.error(`${tag(this.peerName)} whisper exited with code ${code}`);
          if (stderr) console.error(`${tag(this.peerName)} whisper stderr: ${stderr.slice(0, 500)}`);
        }
        if (fs.existsSync(txtPath)) {
          const raw = fs.readFileSync(txtPath, "utf8");
          fs.unlink(txtPath, () => {});
          resolve(raw
            .replace(/\[BLANK_AUDIO\]/gi, "")
            .replace(/\[.*?\]/g, "")
            .replace(/\(.*?\)/g, "")
            .trim()
          );
        } else {
          console.warn(`${tag(this.peerName)} whisper txt not found, falling back to stdout`);
          resolve(stdout.replace(/\[.*?\]/g, "").trim());
        }
      });
    });

    return { promise, proc };
  }

  _transcribe(wavPath) {
    return this._transcribeRaw(wavPath).promise;
  }

  /* ── Ollama reasoning (streaming) ───────────────────── */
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
          stream:   true,
          format:   "json",
          options:  { temperature: 0.25, num_predict: 150 },
        }),
        signal: AbortSignal.timeout(15_000),
      });

      httpStatus = res.status;
      console.log(`${tag(this.peerName)} Ollama HTTP ${httpStatus}`);

      if (!res.ok) {
        const data = await res.json();
        console.error(`${tag(this.peerName)} Ollama error response:`, JSON.stringify(data));
        return { action: "chat", message: "I'm having trouble reaching my brain right now. Please try again." };
      }

      // Read NDJSON stream; break as soon as a complete JSON object with action+message is detected
      let accumulated = "";
      await new Promise((resolve, reject) => {
        let lineBuf = "";
        let done    = false;

        res.body.on("data", chunk => {
          if (done) return;
          lineBuf += chunk.toString();
          let nl;
          while ((nl = lineBuf.indexOf("\n")) !== -1) {
            const line = lineBuf.slice(0, nl).trim();
            lineBuf    = lineBuf.slice(nl + 1);
            if (!line) continue;

            let obj;
            try { obj = JSON.parse(line); } catch { continue; }

            accumulated += obj.message?.content ?? "";

            if (accumulated.includes("}")) {
              const m = accumulated.match(/\{[\s\S]*\}/);
              if (m) {
                try {
                  const parsed = JSON.parse(m[0]);
                  if (parsed.action && parsed.message) {
                    raw  = m[0];
                    done = true;
                    res.body.destroy();
                    resolve();
                    return;
                  }
                } catch {}
              }
            }

            if (obj.done) { done = true; raw = accumulated; resolve(); }
          }
        });

        res.body.on("end",   ()  => { if (!raw) raw = accumulated; resolve(); });
        res.body.on("error", err => { if (raw || done) resolve(); else reject(err); });
      });

      console.log(`${tag(this.peerName)} Ollama raw response: ${raw}`);

      if (!raw) {
        console.error(`${tag(this.peerName)} Ollama returned empty content`);
        return { action: "chat", message: "I got an empty response. Please try again." };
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

  /* ── TTS audio generation ────────────────────────────── */

  // Synthesise text and return resampled Int16Array at 48 kHz, ready to inject.
  async _generateTTSAudio(text) {
    let samples;
    let sampleRate = this.piperSampleRate;

    try {
      const rawPcm = await this._piperSynthesize(text);
      if (!rawPcm) return null;
      const ab = rawPcm.buffer.slice(rawPcm.byteOffset, rawPcm.byteOffset + rawPcm.byteLength);
      samples = new Int16Array(ab);
    } catch (err) {
      console.warn(`${tag(this.peerName)} persistent piper failed (${err.message}), using subprocess fallback`);
      const result = await this._piperSubprocess(text);
      if (!result) return null;
      samples    = result.samples;
      sampleRate = result.sampleRate;
    }

    return resample(samples, sampleRate, SAMPLE_RATE_OUT);
  }

  // Write text to the persistent piper stdin; collect raw PCM from stdout.
  _piperSynthesize(text) {
    return new Promise((resolve, reject) => {
      if (!this.piperProc || this.closed) {
        reject(new Error("piper process not available"));
        return;
      }

      const chunks = [];
      let idleTimer    = null;
      let startTimeout = null;

      const cleanup = () => {
        clearTimeout(idleTimer);
        clearTimeout(startTimeout);
        this.piperProc?.stdout.removeListener("data", onData);
        this.piperProc?.removeListener("close", onProcClose);
      };

      const onData = data => {
        chunks.push(data);
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => { cleanup(); resolve(Buffer.concat(chunks)); }, 300);
      };

      const onProcClose = () => {
        cleanup();
        resolve(chunks.length ? Buffer.concat(chunks) : null);
      };

      startTimeout = setTimeout(() => {
        cleanup();
        reject(new Error("piper synthesis timeout (no audio received)"));
      }, 8_000);

      this.piperProc.stdout.on("data", onData);
      this.piperProc.once("close", onProcClose);
      this.piperProc.stdin.write(text + "\n");
    });
  }

  // Fallback: spawn a fresh piper process writing to a temp WAV file.
  _piperSubprocess(text) {
    const outWav = path.join(os.tmpdir(), `ai_out_${Date.now()}.wav`);
    return new Promise((resolve, reject) => {
      const proc = spawn(this.config.piperCli, [
        "--model",       this.config.piperModel,
        "--output_file", outWav,
      ], { stdio: ["pipe", "ignore", "pipe"] });

      let stderr = "";
      proc.stderr.on("data", d => { stderr += d.toString(); });
      proc.stdin.write(text);
      proc.stdin.end();
      proc.on("error", reject);
      proc.on("close", code => {
        if (code !== 0) {
          console.error(`${tag(this.peerName)} piper fallback exited ${code}. stderr: ${stderr.slice(0, 300)}`);
          reject(new Error(`piper exited ${code}`));
          return;
        }
        if (!fs.existsSync(outWav)) { reject(new Error("piper output file missing")); return; }
        try {
          const result = readWav(outWav);
          fs.unlink(outWav, () => {});
          resolve(result);
        } catch (err) {
          fs.unlink(outWav, () => {});
          reject(err);
        }
      });
    });
  }

  // Used for the greeting and error messages (generates + queues in one call).
  async _speak(text) {
    if (this.closed) return;
    try {
      const audio = await this._generateTTSAudio(text);
      if (audio && !this.closed) await this._queueAudio(audio);
    } catch (err) {
      console.error(`${tag(this.peerName)} speak error: ${err.message}`);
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
    this._cancelSpeculative();
    if (this.piperProc) {
      try { this.piperProc.kill(); } catch {}
      this.piperProc = null;
    }
    if (this.pc) { this.pc.close(); this.pc = null; }
    console.log(`[AIPeer] session closed for "${this.peerName}"`);
  }
}

module.exports = AIPeer;
