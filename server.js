"use strict";
require("dotenv").config();

const express      = require("express");
const http         = require("http");
const https        = require("https");
const WebSocket    = require("ws");
const { execSync } = require("child_process");
const fs           = require("fs");
const os           = require("os");
const path         = require("path");
const crypto       = require("crypto");

// ── Try to load the AI peer (needs @roamhq/wrtc) ─────────────────────────────
let AIPeer = null;
try {
  AIPeer = require("./ai-peer");
  console.log("  ✓ @roamhq/wrtc loaded — AI peer enabled");
} catch (e) {
  console.warn("  ✗ @roamhq/wrtc not available:", e.message);
  console.warn("    Run: npm install   to install dependencies");
  console.warn("    AI peer will be disabled until then.");
}

const isProd = process.env.NODE_ENV === "production" || !!process.env.RENDER;

// ── Build ICE server list from env ────────────────────────────────────────────
function buildIceServers() {
  const stunUrls = (process.env.STUN_URLS || "stun:stun.l.google.com:19302")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);

  const servers = stunUrls.map(url => ({ urls: url }));

  if (process.env.TURN_URL) {
    servers.push({
      urls:       process.env.TURN_URL,
      username:   process.env.TURN_USERNAME  || "",
      credential: process.env.TURN_CREDENTIAL || "",
    });
  }
  return servers;
}

// ── Self-signed TLS cert (local dev only) ─────────────────────────────────────
function generateCert() {
  const localIPs = Object.values(os.networkInterfaces()).flat()
    .filter(n => n.family === "IPv4")
    .map(n => n.address);

  const altLines = [
    "DNS.1 = localhost",
    ...localIPs.map((ip, i) => `IP.${i + 1} = ${ip}`),
  ].join("\n");

  const dir      = fs.mkdtempSync(path.join(os.tmpdir(), "webrtc-"));
  const cfgFile  = path.join(dir, "req.cnf");
  const keyFile  = path.join(dir, "key.pem");
  const certFile = path.join(dir, "cert.pem");

  fs.writeFileSync(cfgFile, [
    "[req]",
    "distinguished_name = dn",
    "x509_extensions    = v3",
    "prompt             = no",
    "[dn]",
    "CN = localhost",
    "[v3]",
    "subjectAltName = @alt",
    "[alt]",
    altLines,
  ].join("\n"));

  execSync(
    `openssl req -x509 -nodes -newkey rsa:2048 -days 365` +
    ` -keyout "${keyFile}" -out "${certFile}"` +
    ` -config "${cfgFile}" -extensions v3`,
    { stdio: "pipe" }
  );

  const key  = fs.readFileSync(keyFile,  "utf8");
  const cert = fs.readFileSync(certFile, "utf8");
  fs.rmSync(dir, { recursive: true });
  return { key, cert };
}

// ── App setup ─────────────────────────────────────────────────────────────────
const app = express();
let server;

if (isProd) {
  server = http.createServer(app);
} else {
  console.log("  Generating self-signed TLS certificate…");
  const pems = generateCert();
  server     = https.createServer({ key: pems.key, cert: pems.cert }, app);
}

const wss = new WebSocket.Server({ server });
app.use(express.static("public"));

// ── Constants ─────────────────────────────────────────────────────────────────
const AI_ID   = "ai-receptionist";
const AI_NAME = process.env.AI_NAME || "Reception";

// ── Human client registry ─────────────────────────────────────────────────────
// Map<id, { ws, name }>
const clients = new Map();

function getHumanPeers() {
  return [...clients.entries()].map(([id, { name }]) => ({ id, name }));
}

function broadcastPeers() {
  const humans  = getHumanPeers();
  // Everyone sees: the AI receptionist + every other human
  const allPeers = [{ id: AI_ID, name: AI_NAME, isAI: true }, ...humans];

  for (const [id, { ws }] of clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    // A client's own peer list excludes themselves
    const forThisClient = allPeers.filter(p => p.id !== id);
    ws.send(JSON.stringify({ type: "peers", peers: forThisClient, selfId: id }));
  }
}

function sendToClient(id, msg) {
  const c = clients.get(id);
  if (c && c.ws.readyState === WebSocket.OPEN) {
    c.ws.send(JSON.stringify(msg));
  }
}

// ── AI peer ───────────────────────────────────────────────────────────────────
const iceServers = buildIceServers();
const aiPeer     = AIPeer ? new AIPeer({
  whisperCli:    process.env.WHISPER_CLI    || "./build/bin/whisper-cli",
  whisperModel:  process.env.WHISPER_MODEL  || "./models/ggml-base.en.bin",
  piperCli:      process.env.PIPER_CLI      || "./piper",
  piperModel:    process.env.PIPER_MODEL    || "./models/en_GB-cori-high.onnx",
  ollamaUrl:     process.env.OLLAMA_URL     || "http://localhost:11434",
  ollamaModel:   process.env.OLLAMA_MODEL   || "gemma3:4b",
  silenceThresh: parseInt(process.env.SILENCE_THRESHOLD) || 600,
  iceServers,

  getPeers: getHumanPeers,

  // Forward a signaling message FROM the AI TO a human client
  sendSignal: (msg) => {
    sendToClient(msg.to, { ...msg, from: AI_ID, fromName: AI_NAME });
  },

  // Handle higher-level events emitted by the AI session
  sendEvent: (event) => {
    if (event.type !== "ai-connect") return;
    const { from: callerId, targetName } = event;

    // Case-insensitive name match
    const match = [...clients.entries()].find(
      ([, { name }]) => name.toLowerCase() === targetName.toLowerCase()
    );

    if (!match) {
      // Tell the AI session the target wasn't found so it can say so
      // (the AI already spoke its "connecting you" message — nothing to do here)
      console.log(`[Server] ai-connect: "${targetName}" not found`);
      return;
    }

    const [targetId, { name: targetName2 }] = match;
    console.log(`[Server] ai-connect: bridging "${clients.get(callerId)?.name}" ↔ "${targetName2}"`);

    // Hang up the AI call first (both sides)
    aiPeer.hangup(callerId);
    sendToClient(callerId, { type: "hangup", from: AI_ID });

    // Tell the caller's browser to initiate a new call to the target
    sendToClient(callerId, {
      type:     "ai-connect",
      peerId:   targetId,
      peerName: targetName2,
    });
  },
}) : null;

if (!aiPeer) {
  console.warn("  AI peer is disabled (wrtc not loaded).");
}

// ── WebSocket handler ─────────────────────────────────────────────────────────
wss.on("connection", ws => {
  const id = crypto.randomBytes(4).toString("hex");
  clients.set(id, { ws, name: "Unknown" });

  ws.on("message", async raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    // ── Client announces its name ──────────────────────────
    if (msg.type === "join") {
      clients.get(id).name = String(msg.name || "Unknown").slice(0, 40);
      broadcastPeers();
      return;
    }

    // ── Messages directed to the AI peer ──────────────────
    if (msg.to === AI_ID) {
      if (!aiPeer) {
        sendToClient(id, { type: "decline", from: AI_ID, fromName: AI_NAME });
        return;
      }
      const sender = clients.get(id);
      switch (msg.type) {
        case "offer":
          await aiPeer.handleOffer(msg.offer, id, sender?.name || "Unknown");
          break;
        case "candidate":
          aiPeer.addIceCandidate(id, msg.candidate);
          break;
        case "hangup":
        case "decline":
          aiPeer.hangup(id);
          break;
      }
      return;
    }

    // ── Forward to another human peer ─────────────────────
    if (msg.to && clients.has(msg.to)) {
      const tgt = clients.get(msg.to);
      if (tgt.ws.readyState === WebSocket.OPEN) {
        tgt.ws.send(JSON.stringify({
          ...msg,
          from:     id,
          fromName: clients.get(id)?.name,
        }));
      }
    }
  });

  ws.on("close", () => {
    if (aiPeer) aiPeer.hangup(id);
    clients.delete(id);
    broadcastPeers();
  });
});

// ── Graceful shutdown ─────────────────────────────────────────────────────────
process.on("SIGTERM", () => {
  if (aiPeer) aiPeer.closeAll();
  server.close(() => process.exit(0));
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PREFERRED_PORT = parseInt(process.env.PORT) || 3000;

function printBanner(port) {
  const line = "─".repeat(52);
  console.log(line);
  console.log("  LocalAI WebRTC Demo" + (isProd ? " (production)" : " (local dev)"));
  console.log(line);
  if (isProd) {
    console.log(`  Listening on port ${port}`);
  } else {
    const nets = Object.values(os.networkInterfaces()).flat()
      .filter(n => n.family === "IPv4" && !n.internal)
      .map(n => n.address);
    console.log(`  Local   → https://localhost:${port}`);
    nets.forEach(ip => console.log(`  Network → https://${ip}:${port}`));
    console.log(line);
    console.log("  ⚠  Accept the self-signed cert warning on first visit.");
  }
  console.log(line);
}

function listen(port) {
  server.listen(port, "0.0.0.0")
    .on("listening", () => printBanner(port))
    .on("error", err => {
      if (err.code === "EADDRINUSE") {
        console.log(`  Port ${port} taken, trying ${port + 1}…`);
        server.close();
        listen(port + 1);
      } else throw err;
    });
}

listen(PREFERRED_PORT);