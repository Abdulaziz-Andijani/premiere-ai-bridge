'use strict';

/**
 * Minimal WAV (RIFF/PCM) parser — no external dependencies.
 * Supports 16-bit / 24-bit / 32-bit integer PCM and 32-bit IEEE float,
 * mono or multi-channel (channels are downmixed to mono for analysis).
 *
 * Premiere's built-in export presets produce plain PCM WAV, so this
 * covers what the plugin will actually hand us. If Premiere ever hands
 * us a compressed format, parseWav() throws a clear error instead of
 * silently returning garbage — that's the kind of failure Codex kept
 * hitting blind.
 */

function readWavHeader(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a RIFF/WAVE file (unexpected header).');
  }

  let offset = 12;
  let fmt = null;
  let dataOffset = -1;
  let dataLength = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (chunkId === 'fmt ') {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        byteRate: buf.readUInt32LE(body + 8),
        blockAlign: buf.readUInt16LE(body + 12),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (chunkId === 'data') {
      dataOffset = body;
      dataLength = chunkSize;
    }

    // Chunks are word-aligned.
    offset = body + chunkSize + (chunkSize % 2);
  }

  if (!fmt) throw new Error('WAV file has no fmt chunk.');
  if (dataOffset < 0) throw new Error('WAV file has no data chunk.');

  // Guard against a truncated/streamed data chunk size.
  dataLength = Math.min(dataLength, buf.length - dataOffset);

  return { fmt, dataOffset, dataLength };
}

/**
 * Parses a WAV file buffer into a mono Float32Array of samples in [-1, 1],
 * plus the sample rate.
 */
function parseWav(buf) {
  const { fmt, dataOffset, dataLength } = readWavHeader(buf);
  const { channels, bitsPerSample, audioFormat, sampleRate } = fmt;

  const bytesPerSample = bitsPerSample / 8;
  const frameCount = Math.floor(dataLength / (bytesPerSample * channels));
  const mono = new Float32Array(frameCount);

  const isFloat = audioFormat === 3;
  const isPcm = audioFormat === 1 || audioFormat === 0xfffe; // 0xFFFE = WAVE_FORMAT_EXTENSIBLE

  if (!isFloat && !isPcm) {
    throw new Error(
      `Unsupported WAV audio format code ${audioFormat}. Export as a plain PCM or WAV preset, not a compressed one.`
    );
  }

  for (let i = 0; i < frameCount; i++) {
    let acc = 0;
    for (let ch = 0; ch < channels; ch++) {
      const pos = dataOffset + (i * channels + ch) * bytesPerSample;
      let sample = 0;

      if (isFloat && bitsPerSample === 32) {
        sample = buf.readFloatLE(pos);
      } else if (bitsPerSample === 16) {
        sample = buf.readInt16LE(pos) / 32768;
      } else if (bitsPerSample === 24) {
        const b0 = buf[pos];
        const b1 = buf[pos + 1];
        const b2 = buf[pos + 2];
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val |= ~0xffffff; // sign-extend
        sample = val / 8388608;
      } else if (bitsPerSample === 32) {
        sample = buf.readInt32LE(pos) / 2147483648;
      } else if (bitsPerSample === 8) {
        sample = (buf.readUInt8(pos) - 128) / 128;
      } else {
        throw new Error(`Unsupported bit depth: ${bitsPerSample}`);
      }
      acc += sample;
    }
    mono[i] = acc / channels;
  }

  return { samples: mono, sampleRate, durationSec: frameCount / sampleRate };
}

module.exports = { parseWav };
