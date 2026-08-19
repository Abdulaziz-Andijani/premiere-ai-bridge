'use strict';

/**
 * Premiere AI Bridge — local server.
 *
 * Listens ONLY on 127.0.0.1. It never talks to the internet, never
 * accepts connections from other machines, and never uploads anything.
 * Its only job is: read a WAV file that the Premiere plugin already
 * exported to disk, find likely lyric-phrase start times in it, and
 * hand those timestamps back. All Premiere-side editing happens in the
 * plugin itself, not here.
 *
 * Deliberately dependency-light (Express only) and deliberately not
 * running a Python subprocess or downloading a model — that was the
 * exact failure mode in your last build: a background process that
 * could silently die with the panel showing no error.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { parseWav } = require('./lib/wav');
const { detectPhraseCues } = require('./lib/onset');

const PORT = process.env.PORT ? Number(process.env.PORT) : 43117;
const HOST = '127.0.0.1';

let dataDir = process.env.BRIDGE_DATA_DIR || path.join(__dirname, 'data');

function ensureDataDir() {
  fs.mkdirSync(dataDir, { recursive: true });
}
ensureDataDir();

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    // Local-only panel origin; UXP panels load from a file:// / uxp:// origin.
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    const max = 2 * 1024 * 1024; // 2MB is plenty for JSON control messages
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

// Resolve a path that's either absolute, or relative to the configured data dir.
// Rejects anything that tries to escape the data dir when it's given as relative.
function resolveDataPath(inputPath) {
  if (path.isAbsolute(inputPath)) return inputPath;
  const resolved = path.resolve(dataDir, inputPath);
  if (!resolved.startsWith(path.resolve(dataDir))) {
    throw new Error('Path escapes the configured data directory.');
  }
  return resolved;
}

const routes = {
  'GET /health': async (req, res) => {
    sendJson(res, 200, { ok: true, dataDir, port: PORT, version: '0.1.0' });
  },

  'GET /config': async (req, res) => {
    sendJson(res, 200, { dataDir });
  },

  'POST /config': async (req, res) => {
    const body = await readBody(req);
    if (typeof body.dataDir !== 'string' || !body.dataDir.trim()) {
      return sendJson(res, 400, { ok: false, error: 'dataDir (string) is required' });
    }
    dataDir = body.dataDir;
    ensureDataDir();
    sendJson(res, 200, { ok: true, dataDir });
  },

  // Analyze a WAV file already exported by the Premiere plugin and
  // return candidate lyric-phrase cue times, in seconds relative to
  // the start of that exported file (i.e. relative to the sequence
  // In point the plugin exported from).
  'POST /analyze': async (req, res) => {
    const body = await readBody(req);
    if (typeof body.audioPath !== 'string' || !body.audioPath.trim()) {
      return sendJson(res, 400, { ok: false, error: 'audioPath (string) is required' });
    }

    let fullPath;
    try {
      fullPath = resolveDataPath(body.audioPath);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }

    if (!fs.existsSync(fullPath)) {
      return sendJson(res, 404, { ok: false, error: `File not found: ${fullPath}` });
    }

    let buf;
    try {
      buf = fs.readFileSync(fullPath);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: `Could not read file: ${e.message}` });
    }

    let parsed;
    try {
      parsed = parseWav(buf);
    } catch (e) {
      return sendJson(res, 422, {
        ok: false,
        error: `Could not parse WAV: ${e.message}`,
        hint: 'Export using a plain PCM/WAV preset (Premiere\u2019s built-in \u201cWaveform Audio\u201d preset works).',
      });
    }

    const opts = {};
    if (typeof body.minGapSec === 'number') opts.minGapSec = body.minGapSec;
    if (typeof body.riseDb === 'number') opts.riseDb = body.riseDb;
    if (typeof body.silenceDb === 'number') opts.silenceDb = body.silenceDb;

    const { cues, debug } = detectPhraseCues(parsed.samples, parsed.sampleRate, opts);

    sendJson(res, 200, {
      ok: true,
      durationSec: parsed.durationSec,
      sampleRate: parsed.sampleRate,
      cues,
      debug,
    });
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const key = `${req.method} ${url.pathname}`;
  const handler = routes[key];

  if (!handler) {
    return sendJson(res, 404, { ok: false, error: `No route for ${key}` });
  }

  try {
    await handler(req, res);
  } catch (e) {
    sendJson(res, 500, { ok: false, error: e.message || String(e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Premiere AI Bridge listening at http://${HOST}:${PORT}`);
  console.log(`Data directory: ${dataDir}`);
  console.log('Leave this window open while you work in Premiere. Press Ctrl+C to stop.');
});

process.on('SIGINT', () => {
  console.log('\nStopping Premiere AI Bridge.');
  process.exit(0);
});
