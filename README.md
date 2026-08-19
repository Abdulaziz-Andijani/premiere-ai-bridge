# Premiere AI Bridge

A UXP panel for Premiere Pro (25.6+) + a small local bridge, built around
one workflow: turn pasted lyrics into timed text-graphic clips over a
chosen section of a Rotana promo, using audio — not the lyrics — to
decide the timing.

```
Select seed graphic (once)
        ↓
Set In/Out on the timeline
        ↓
Analyze In/Out audio  →  bridge detects phrase-start cues
        ↓
Paste lyrics  →  matched 1:1 to cues, in order
        ↓
Review segments (edit any line or you can re-run Analyze)
        ↓
Create text elements  →  clones land on the first empty track above the range
```

---

## Seamless updates — no Premiere restart

**You will not need to restart Premiere, or even click Reload, for changes
to `index.html`, `index.js`, or `styles.css`.** In UXP Developer Tool,
load the plugin with **Load & Watch**, not plain **Load**. Watch mode
picks up saved changes to those three files automatically.

Two things that *do* still need a manual step, and why:

- **`manifest.json` changes** (permissions, panel size, etc.) need
  **Unload → Load** in UXP Developer Tool. That's a UDT action, not a
  Premiere restart — Premiere itself stays open the whole time.
- **`bridge/server.js` (or anything in `bridge/lib/`) changes** need the
  bridge's PowerShell window restarted: `Ctrl+C`, then `node server.js`
  again. That's a separate process from Premiere entirely — the panel
  just starts polling `/health` again and reconnects on its own once
  the bridge is back (see `pollHealth()` in `index.js`), no plugin
  reload needed.

So in practice: iterate on panel behavior with Load & Watch running and
you'll see changes live; only touch UDT's Load button if you change the
manifest; only touch the bridge window if you change server-side logic.

---

## One-time setup

1. **Node.js 18+** installed on your machine.
2. In Premiere: **Edit → Preferences → Plugins → Enable Developer Mode**,
   then restart Premiere once (this one restart is unavoidable — it's how
   Developer Mode itself gets enabled, not related to plugin updates).
3. Open **UXP Developer Tool** → **Add Plugin** → select
   `premiere-plugin/manifest.json` → **Load & Watch**.
4. In Premiere: **Window → UXP Plugins → Lyrics Bridge**.
5. Open PowerShell in `bridge/`:
   ```powershell
   cd bridge
   node server.js
   ```
   Leave this window open. You should see:
   ```
   Premiere AI Bridge listening at http://127.0.0.1:43117
   ```
   The panel's status bar turns green within a few seconds once it's up.

## Using it

1. **Seed graphic** — create one plain text graphic in Premiere (Type
   tool), style it however you want, select it, click **Use selected
   clip as seed**. You only do this once per project/style — every
   generated lyric line is a clone of this clip.
2. **Range** — set In/Out points around your 19–45s section, click
   **Refresh**.
3. **Analyze In/Out audio** — the first time, it'll ask you to pick a
   `.epr` export preset (any plain WAV/audio preset works — Premiere's
   built-in "Waveform Audio" preset is the simplest). It's remembered
   for the rest of the session. This exports only the In/Out range and
   sends it to the local bridge for cue detection — audio never leaves
   your machine.
4. **Paste lyrics** — one line per phrase. If the line count and cue
   count don't match, you'll see a warning; the extra/missing lines are
   still shown so you can fix them or re-paste.
5. **Review lyric segments** — each row is editable. Times are detected
   from audio and aren't editable here yet (re-run Analyze with a
   different range/preset if the cues are off).
6. **Create text elements** — clones the seed onto the first empty
   video track above every clip in the In/Out range, trims each clone
   to its segment's duration, and sets its text.

---

## What to know before relying on this

**No Premiere API creates a text graphic from nothing.** I checked
Adobe's current public UXP type definitions directly (not the
changelog, the actual shipped `.d.ts`) — there's no `createTitle` or
equivalent. Every generated lyric line is a *clone* of the one seed
graphic you select in step 1. This is the one part of the plan from
your earlier conversation that isn't achievable as last described
("no seed required") — it needs exactly one, same as you'd originally
agreed to before backing off it.

**The "Source Text" field is auto-detected by guessing, not by a
documented API.** There's no public method that says "give me the text
param." `findTextParam()` in `index.js` scans the clip's component
chain for a component whose display name contains "text" and a
parameter whose value is a string. This should work for a plain
Premiere Type-tool graphic, but if it doesn't on your machine, use the
**Inspect selected clip** button — it logs the full component/param
list to the console (UXP Developer Tools → Debug) so you can see
exactly what's there and adjust `findTextParam()` accordingly, instead
of guessing blind the way the earlier build did.

**Cue detection is energy-based, not vocal transcription.** It finds
places where the mixed audio rises out of a relative dip — a
reasonable proxy for "a new phrase starts," but it will occasionally
mistake a loud drum hit or instrument entrance for a phrase start, and
it won't know a sustained note is still the same phrase. You already
said you don't need 100% automation here — every cue is visible and
every line is editable in Review before anything touches the timeline.
`/analyze` accepts optional `minGapSec`, `riseDb`, `silenceDb`
overrides if the defaults are off for a particular song (busy/loud
mixes may need a lower `silenceDb`, i.e. closer to 0).

**Podcast silence-trimming is intentionally not in here.** As covered
before, that needs true ripple cuts on continuous source media, which
is a different feature built on `SequenceEditor.createRemoveItemsAction`
against real clips — not this clone-based graphics workflow. Worth a
separate panel section later, not bolted onto this one.

## Files

```
premiere-ai-bridge/
├── bridge/
│   ├── server.js       # local-only HTTP server (127.0.0.1)
│   ├── lib/
│   │   ├── wav.js       # WAV/PCM parser
│   │   └── onset.js     # phrase-cue detector
│   ├── package.json
│   └── data/            # exported audio lands here by default
└── premiere-plugin/
    ├── manifest.json
    ├── index.html
    ├── index.js
    ├── styles.css
    └── icons/
```
