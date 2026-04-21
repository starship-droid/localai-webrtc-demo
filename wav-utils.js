"use strict";
const fs = require("fs");

/**
 * Write an array of Int16 PCM samples to a WAV file.
 * @param {string} filepath
 * @param {Int16Array|number[]} samples
 * @param {number} sampleRate
 * @param {number} [channels=1]
 */
function writePcmToWav(filepath, samples, sampleRate, channels = 1) {
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);               // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], 44 + i * 2);
  }
  fs.writeFileSync(filepath, buf);
}

/**
 * Read a WAV file and return its PCM samples plus metadata.
 * @param {string} filepath
 * @returns {{ samples: Int16Array, sampleRate: number, channels: number }}
 */
function readWav(filepath) {
  const buf = fs.readFileSync(filepath);
  const sampleRate = buf.readUInt32LE(24);
  const channels   = buf.readUInt16LE(22);
  // Walk chunks to find "data"
  let offset = 12;
  while (offset < buf.length - 8) {
    const tag  = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (tag === "data") {
      const count   = Math.floor(size / 2);
      const samples = new Int16Array(count);
      for (let i = 0; i < count; i++) {
        samples[i] = buf.readInt16LE(offset + 8 + i * 2);
      }
      return { samples, sampleRate, channels };
    }
    offset += 8 + ((size + 1) & ~1); // keep aligned to 2-byte boundary
  }
  return { samples: new Int16Array(0), sampleRate: 22050, channels: 1 };
}

/**
 * Resample Int16Array from srcRate to dstRate using linear interpolation.
 * @param {Int16Array} samples
 * @param {number} srcRate
 * @param {number} dstRate
 * @returns {Int16Array}
 */
function resample(samples, srcRate, dstRate) {
  if (srcRate === dstRate) return samples;
  const ratio  = srcRate / dstRate;
  const outLen = Math.floor(samples.length / ratio);
  const out    = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos  = i * ratio;
    const idx  = Math.floor(pos);
    const frac = pos - idx;
    const a    = samples[idx]     ?? 0;
    const b    = samples[idx + 1] ?? 0;
    out[i]     = Math.round(a + (b - a) * frac);
  }
  return out;
}

/**
 * Calculate RMS energy of a sample buffer (useful for VAD).
 * @param {Int16Array} samples
 * @returns {number}
 */
function rms(samples) {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

module.exports = { writePcmToWav, readWav, resample, rms };
