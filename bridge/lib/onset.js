'use strict';

/**
 * Phrase-start ("cue") detection over a mono audio signal.
 *
 * This is deliberately NOT a vocal-transcription/alignment model. Codex's
 * plan (download + run a local speech model per analysis) is exactly the
 * part that kept silently dying with no process supervision. This instead
 * uses a plain energy-onset detector:
 *
 *   1. Compute a short-time RMS envelope.
 *   2. Smooth it.
 *   3. Convert to dB and track a rising edge relative to a local floor.
 *   4. Flag a "cue" wherever the envelope rises sharply out of a
 *      relative dip — i.e. where a new sung phrase most likely starts
 *      after a breath, pause, or instrumental gap.
 *   5. Enforce a minimum spacing between cues so it doesn't fire on
 *      every syllable.
 *
 * It will NOT reliably distinguish "singer resumes" from "loud drum hit."
 * That matches what you already told Codex you expect — you're not
 * relying on 100% automatic accuracy, and every cue is editable in the
 * Review step before anything gets created in Premiere.
 */

function frameEnergies(samples, sampleRate, frameMs = 25, hopMs = 10) {
  const frameSize = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const hopSize = Math.max(1, Math.round((sampleRate * hopMs) / 1000));
  const frames = [];

  for (let start = 0; start + frameSize <= samples.length; start += hopSize) {
    let sumSq = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = samples[start + i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / frameSize);
    frames.push({ time: start / sampleRate, rms });
  }
  return { frames, hopSec: hopSize / sampleRate };
}

function smooth(values, windowSize) {
  const out = new Array(values.length);
  const half = Math.floor(windowSize / 2);
  for (let i = 0; i < values.length; i++) {
    let sum = 0;
    let n = 0;
    for (let j = i - half; j <= i + half; j++) {
      if (j >= 0 && j < values.length) {
        sum += values[j];
        n++;
      }
    }
    out[i] = sum / n;
  }
  return out;
}

function toDb(rms) {
  const floor = 1e-6;
  return 20 * Math.log10(Math.max(rms, floor));
}

/**
 * @param {Float32Array} samples mono samples in [-1, 1]
 * @param {number} sampleRate
 * @param {object} opts
 * @param {number} opts.minGapSec  minimum time between two detected cues (default 0.9s — roughly a short lyric phrase)
 * @param {number} opts.riseDb     dB rise from the local floor required to count as a new phrase (default 6dB)
 * @param {number} opts.silenceDb  dB below which the signal counts as "quiet enough to allow a new cue" (default -34dB, relative to peak-normalized signal)
 * @returns {{cues: number[], debug: object}}
 */
function detectPhraseCues(samples, sampleRate, opts = {}) {
  const minGapSec = opts.minGapSec ?? 0.9;
  const riseDb = opts.riseDb ?? 6;
  const silenceDb = opts.silenceDb ?? -20;

  // Normalize to the signal's own peak so the dB thresholds behave
  // consistently regardless of how the mix was exported/leveled.
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  const norm = peak > 0 ? 1 / peak : 1;
  const normed = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) normed[i] = samples[i] * norm;

  const { frames, hopSec } = frameEnergies(normed, sampleRate);
  if (frames.length === 0) return { cues: [], debug: { frames: 0 } };

  const dbRaw = frames.map((f) => toDb(f.rms));
  const dbSmooth = smooth(dbRaw, 5);

  // Track a slow-moving "floor" (recent local minimum) to compare rises against.
  const floorWindowFrames = Math.max(1, Math.round(0.6 / hopSec)); // ~0.6s lookback
  const cues = [];
  let lastCueTime = -Infinity;

  for (let i = 0; i < dbSmooth.length; i++) {
    const windowStart = Math.max(0, i - floorWindowFrames);
    let floor = Infinity;
    for (let j = windowStart; j < i; j++) floor = Math.min(floor, dbSmooth[j]);
    if (!isFinite(floor)) continue;

    const t = frames[i].time;
    const rise = dbSmooth[i] - floor;
    const recentlyQuiet = floor <= silenceDb; // the dip before this rise was actually quiet-ish

    if (rise >= riseDb && recentlyQuiet && t - lastCueTime >= minGapSec) {
      cues.push(Number(t.toFixed(3)));
      lastCueTime = t;
    }
  }

  // Always treat the very start of the analyzed range as the first cue —
  // this matches the workflow (the first lyric segment starts at the
  // sequence In point, not at the first detected rise inside it).
  if (cues.length === 0 || cues[0] > 0.15) {
    cues.unshift(0);
  }

  return {
    cues,
    debug: {
      frameCount: frames.length,
      hopSec,
      peak,
      params: { minGapSec, riseDb, silenceDb },
    },
  };
}

module.exports = { detectPhraseCues, frameEnergies, smooth, toDb };
