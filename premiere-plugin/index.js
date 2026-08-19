/* global require */
'use strict';

/**
 * Premiere AI Bridge — panel logic.
 *
 * IMPORTANT FOR "SEAMLESS UPDATES":
 * This file, index.html, and styles.css are all watched by UXP's
 * "Load & Watch" — editing any of them and saving reloads the panel
 * automatically, with NO Premiere restart and no manual "Reload" click.
 * Only manifest.json changes require Unload -> Load in UDT (not a
 * Premiere restart either). Nothing in this file reads anything that
 * lives in the manifest at runtime except the bridge URL below, which
 * only changes if you change the bridge's port — see README.
 *
 * The bridge (bridge/server.js) is a separate long-running process.
 * Editing IT requires stopping and restarting that one PowerShell
 * window (Ctrl+C, then re-run). That never touches Premiere or this
 * panel either — the panel just calls the same HTTP endpoint again
 * once the bridge is back up.
 */

const ppro = require('premierepro');
const uxp = require('uxp');
const fs = uxp.storage.localFileSystem;

const BRIDGE_URL = 'http://127.0.0.1:43117';

// ---- module state -----------------------------------------------------
const state = {
  bridgeOk: false,
  bridgeDataDir: null,
  seedProjectItem: null,
  seedTrackIndex: null,
  seedDurationTicks: null,
  presetToken: null, // remembered .epr file token, picked once
  sequence: null,
  inPointTick: null,
  outPointTick: null,
  inSeconds: null,
  outSeconds: null,
  lastAnalyzedAudioPath: null,
  cues: [], // seconds, relative to inSeconds
  segments: [], // { startSec, endSec, text }
  targetTrackIndex: null,
};

// ---- small DOM helpers -------------------------------------------------
const $ = (id) => document.getElementById(id);

function setStatus(kind, message) {
  const el = $('statusBar');
  el.className = `status status-${kind}`;
  el.textContent = message;
}

function fmtTime(sec) {
  if (sec == null || Number.isNaN(sec)) return '--:--.--';
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(2).padStart(5, '0');
  return `${m}:${s}`;
}

// ---- bridge connectivity -----------------------------------------------
async function pollHealth() {
  try {
    const res = await fetch(`${BRIDGE_URL}/health`, { method: 'GET' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.bridgeOk = true;
    state.bridgeDataDir = data.dataDir;
    setStatus('ok', `Connected to local bridge · ${data.dataDir}`);
  } catch (e) {
    state.bridgeOk = false;
    setStatus('err', `Bridge not reachable at ${BRIDGE_URL} — start it, then this reconnects automatically.`);
  }
}

// ---- Premiere helpers ----------------------------------------------------
async function getActiveSequence() {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error('No active project.');
  const sequence = await project.getActiveSequence();
  if (!sequence) throw new Error('No active sequence. Open a sequence in Premiere first.');
  return { project, sequence };
}

// Windows-safe path join without a `path` module (UXP panels are not Node).
function joinPath(dir, name) {
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

// ---- 1. Seed graphic -----------------------------------------------------
$('btnUseSelected').addEventListener('click', async () => {
  try {
    const { sequence } = await getActiveSequence();
    const selection = await sequence.getSelection();
    const items = await selection.getTrackItems();
    if (!items || items.length === 0) {
      setStatus('warn', 'Nothing selected in the timeline. Select your text graphic clip first.');
      return;
    }
    const item = items[0];
    const projectItem = await item.getProjectItem();
    const trackIndex = await item.getTrackIndex();
    const duration = await item.getDuration();

    state.seedProjectItem = projectItem;
    state.seedTrackIndex = trackIndex;
    state.seedDurationTicks = duration;

    const name = await item.getName();
    $('seedStatus').textContent = `Seed: ${name} (V${trackIndex + 1})`;
    $('seedStatus').className = 'pill pill-ok';
  } catch (e) {
    console.error('[AI Bridge] Use selected clip failed:', e);
    setStatus('err', `Could not read the selected clip: ${e.message}`);
  }
});

// Diagnostic: log the selected clip's component chain so we can confirm
// which component/param is the actual "Source Text" on THIS install.
// This exists specifically so nobody has to guess-and-check against a
// live Premiere session the way the earlier build did.
$('btnInspect').addEventListener('click', async () => {
  try {
    const { sequence } = await getActiveSequence();
    const selection = await sequence.getSelection();
    const items = await selection.getTrackItems();
    if (!items || items.length === 0) {
      console.log('[AI Bridge] Inspect: nothing selected.');
      setStatus('warn', 'Nothing selected — select the clip you want to inspect.');
      return;
    }
    const item = items[0];
    const chain = await item.getComponentChain();
    const count = chain.getComponentCount();
    console.log(`[AI Bridge] Component chain (${count} components):`);
    for (let i = 0; i < count; i++) {
      const comp = chain.getComponentAtIndex(i);
      const displayName = await comp.getDisplayName();
      const matchName = await comp.getMatchName();
      const paramCount = comp.getParamCount();
      console.log(`  [${i}] ${displayName} (${matchName}) — ${paramCount} params`);
      for (let p = 0; p < paramCount; p++) {
        try {
          const param = comp.getParam(p);
          const start = await param.getStartValue();
          console.log(`      param[${p}] startValue =`, start && start.value !== undefined ? start.value : start);
        } catch (pe) {
          console.log(`      param[${p}] (could not read value)`);
        }
      }
    }
    setStatus('ok', 'Logged component chain to the console (UXP Developer Tools > Debug).');
  } catch (e) {
    console.error('[AI Bridge] Inspect failed:', e);
    setStatus('err', `Inspect failed: ${e.message}`);
  }
});

// ---- 2. Range --------------------------------------------------------
async function refreshRange() {
  try {
    const { sequence } = await getActiveSequence();
    const inPoint = await sequence.getInPoint();
    const outPoint = await sequence.getOutPoint();
    state.sequence = sequence;
    state.inPointTick = inPoint;
    state.outPointTick = outPoint;
    state.inSeconds = Number(inPoint.seconds);
    state.outSeconds = Number(outPoint.seconds);

    const dur = state.outSeconds - state.inSeconds;
    if (!(dur > 0)) {
      $('rangeDisplay').textContent = 'In/Out points are not set (or Out is before In). Set them on the timeline.';
      return;
    }
    $('rangeDisplay').textContent =
      `In ${fmtTime(state.inSeconds)}  →  Out ${fmtTime(state.outSeconds)}   (${dur.toFixed(2)}s)`;
  } catch (e) {
    console.error('[AI Bridge] Refresh range failed:', e);
    $('rangeDisplay').textContent = `Could not read range: ${e.message}`;
  }
}
$('btnRefreshRange').addEventListener('click', refreshRange);

// ---- 3. Analyze --------------------------------------------------------
async function pickPresetOnce() {
  if (state.presetToken) return state.presetToken;
  setStatus('warn', 'Pick a WAV export preset (.epr) — this is asked once and remembered for this session.');
  const file = await fs.getFileForOpening({ types: ['epr'] });
  if (!file) throw new Error('No preset file selected.');
  state.presetToken = file.nativePath;
  return state.presetToken;
}

$('btnAnalyze').addEventListener('click', async () => {
  const btn = $('btnAnalyze');
  const statusEl = $('analyzeStatus');
  btn.disabled = true;
  try {
    await refreshRange();
    if (!(state.outSeconds > state.inSeconds)) {
      throw new Error('Set In/Out points in the timeline before analyzing.');
    }
    if (!state.bridgeOk) {
      throw new Error('Bridge is not connected. Start bridge/server.js first.');
    }

    const presetFile = await pickPresetOnce();

    statusEl.textContent = 'Exporting In/Out audio…';
    const outputFile = joinPath(state.bridgeDataDir, `analysis_${Date.now()}.wav`);

    const encoder = await ppro.EncoderManager.getManager();
    const ok = await encoder.exportSequence(
      state.sequence,
      ppro.Constants.ExportType.IMMEDIATELY,
      outputFile,
      presetFile,
      false // exportFull=false -> export the In/Out work area only, not the whole sequence
    );
    if (!ok) throw new Error('Premiere reported the export did not start. Check the preset is a WAV/audio-only preset.');

    statusEl.textContent = 'Analyzing exported audio…';
    const audioFileName = outputFile.split(/[\\/]/).pop();
    const res = await fetch(`${BRIDGE_URL}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioPath: audioFileName }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || `Bridge returned HTTP ${res.status}`);

    state.lastAnalyzedAudioPath = outputFile;
    state.cues = data.cues;
    statusEl.textContent = `Found ${data.cues.length} candidate cue(s) in ${data.durationSec.toFixed(2)}s of audio.`;
    buildSegmentsFromCues();
  } catch (e) {
    console.error('[AI Bridge] Analyze failed:', e);
    statusEl.textContent = `Analyze failed: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
});

// ---- 4/5. Lyrics + segments --------------------------------------------
function buildSegmentsFromCues() {
  const lines = $('lyricsInput').value.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  const cues = state.cues;
  const warn = $('segmentCountWarning');

  if (cues.length === 0) {
    $('segmentsList').innerHTML = '<div class="empty-hint">No cues detected. Try Analyze again, or paste lyrics and adjust manually.</div>';
    warn.style.display = 'none';
    return;
  }

  if (lines.length !== cues.length) {
    warn.style.display = '';
    warn.textContent = `${lines.length} lyric line(s) vs ${cues.length} detected cue(s) — mismatch`;
  } else {
    warn.style.display = 'none';
  }

  const segCount = Math.min(lines.length || cues.length, cues.length);
  state.segments = [];
  const listEl = $('segmentsList');
  listEl.innerHTML = '';

  for (let i = 0; i < cues.length; i++) {
    const startSec = state.inSeconds + cues[i];
    const endSec = i + 1 < cues.length ? state.inSeconds + cues[i + 1] : state.outSeconds;
    const text = lines[i] || '';

    state.segments.push({ startSec, endSec, text });

    const row = document.createElement('div');
    row.className = 'segment-row';
    const timeEl = document.createElement('span');
    timeEl.className = 'segment-time';
    timeEl.textContent = fmtTime(startSec);
    const textEl = document.createElement('input');
    textEl.className = 'segment-text';
    textEl.type = 'text';
    textEl.value = text;
    textEl.dataset.index = String(i);
    textEl.addEventListener('input', (ev) => {
      state.segments[i].text = ev.target.value;
    });

    row.appendChild(timeEl);
    row.appendChild(textEl);
    listEl.appendChild(row);
  }

  $('btnCreate').disabled = !(state.seedProjectItem && state.segments.length > 0);
  computeTargetTrack();
}
$('lyricsInput').addEventListener('input', () => {
  if (state.cues.length > 0) buildSegmentsFromCues();
});

// ---- Target track: first empty video track above all clips in range ----
async function computeTargetTrack() {
  try {
    const { sequence } = await getActiveSequence();
    const trackCount = await sequence.getVideoTrackCount();
    const inSec = state.inSeconds;
    const outSec = state.outSeconds;
    let highestOccupied = -1;

    for (let t = 0; t < trackCount; t++) {
      const track = await sequence.getVideoTrack(t);
      const items = track.getTrackItems(1 /* Constants.TrackItemType.CLIP */, false);
      for (const item of items) {
        const s = Number((await item.getStartTime()).seconds);
        const e = Number((await item.getEndTime()).seconds);
        if (s < outSec && e > inSec) {
          highestOccupied = Math.max(highestOccupied, t);
          break;
        }
      }
    }

    state.targetTrackIndex = highestOccupied + 1; // if nothing occupied, this is 0
    $('targetTrackDisplay').textContent = `V${state.targetTrackIndex + 1}`;
  } catch (e) {
    console.error('[AI Bridge] computeTargetTrack failed:', e);
  }
}

// ---- 6. Create text elements --------------------------------------------
async function findTextParam(trackItem) {
  const chain = await trackItem.getComponentChain();
  const count = chain.getComponentCount();
  for (let i = 0; i < count; i++) {
    const comp = chain.getComponentAtIndex(i);
    const displayName = (await comp.getDisplayName()) || '';
    if (!/text/i.test(displayName)) continue;
    const paramCount = comp.getParamCount();
    for (let p = 0; p < paramCount; p++) {
      const param = comp.getParam(p);
      const start = await param.getStartValue();
      const val = start && start.value !== undefined ? start.value : start;
      if (typeof val === 'string') return param;
    }
  }
  return null; // caller should fall back to the Inspect button to find it manually
}

$('btnCreate').addEventListener('click', async () => {
  const btn = $('btnCreate');
  btn.disabled = true;
  try {
    if (!state.seedProjectItem) throw new Error('Set a seed graphic first (step 1).');
    if (state.segments.length === 0) throw new Error('No segments to create.');
    if (state.targetTrackIndex == null) await computeTargetTrack();

    const { project, sequence } = await getActiveSequence();
    const editor = ppro.SequenceEditor.getEditor(sequence);

    // Phase 1: insert one clone of the seed per segment, at each start time.
    project.executeTransaction((compound) => {
      for (const seg of state.segments) {
        const startTick = ppro.TickTime.createWithSeconds(seg.startSec);
        const action = editor.createInsertProjectItemAction(
          state.seedProjectItem,
          startTick,
          state.targetTrackIndex,
          state.targetTrackIndex, // audio track index — harmless for a video-only graphic
          false
        );
        compound.addAction(action);
      }
    }, 'Insert lyric graphic clones');

    // Phase 2: re-query the target track, match each new clip back to its
    // segment by start time, then trim its end and set its text.
    // Action objects must be added synchronously inside executeTransaction,
    // so we resolve matches + params first, then build one transaction.
    const track = await sequence.getVideoTrack(state.targetTrackIndex);
    const items = track.getTrackItems(1, false);
    const tolerance = 0.05; // seconds

    const matchedActions = [];
    for (const seg of state.segments) {
      let found = null;
      for (const item of items) {
        const s = Number((await item.getStartTime()).seconds);
        if (Math.abs(s - seg.startSec) <= tolerance) { found = item; break; }
      }
      if (!found) {
        console.warn('[AI Bridge] Could not match a created clip to segment at', seg.startSec);
        continue;
      }
      const endTick = ppro.TickTime.createWithSeconds(seg.endSec);
      matchedActions.push({ action: found.createSetEndAction(endTick) });

      const textParam = await findTextParam(found);
      if (textParam) {
        const keyframe = textParam.createKeyframe(seg.text);
        matchedActions.push({ action: textParam.createSetValueAction(keyframe) });
      } else {
        console.warn('[AI Bridge] Could not auto-find the Source Text param for a clone — use "Inspect selected clip" on one of the generated clips to find it, then set it manually for now.');
      }
    }

    project.executeTransaction((compound) => {
      for (const m of matchedActions) compound.addAction(m.action);
    }, 'Trim and fill lyric graphic clones');

    setStatus('ok', `Created ${state.segments.length} lyric element(s) on V${state.targetTrackIndex + 1}.`);
  } catch (e) {
    console.error('[AI Bridge] Create failed:', e);
    setStatus('err', `Create failed: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
});

// ---- boot ---------------------------------------------------------------
pollHealth();
setInterval(pollHealth, 4000);
refreshRange();
