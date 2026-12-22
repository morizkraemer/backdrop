const { spawn, execFile } = require('child_process');
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const multer = require('multer');
const { WebSocketServer } = require('ws');
const config = require('./config');
const { MpvController } = require('./mpv-controller');
const { createStateManager } = require('./state');
const { analyzeMedia, probeAudio, removeThumbnail } = require('./media-info');
const { createMatrix } = require('./hdmi-matrix');
const { listenArtNet } = require('./artnet');
const { createRemoteUpload } = require('./remote-upload');
const { createVisualsLab } = require('./visuals-lab');
const { createGrid, DMX_FUNCTIONS: gridDmxFunctions, SHAPES: gridShapes, COLS: gridCols, CELLS: gridCells } = require('./grid');
const gdtf = require('./gdtf');
const { createStrobe, DMX_FUNCTIONS: strobeDmxFunctions } = require('./strobe');
const visuals = require('./visuals');
const { isEps, convertEps } = require('./eps');
const { createHighlights } = require('./highlights');

const ALLOWED_EXT = [
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'eps',
  'mp4', 'webm', 'mkv', 'avi', 'mov', 'm4v',
];
const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'];
const TRANSITION_TIMEOUT_MS = 2000;
// What the wall shows (the tabs at the top of every page): the cue list, the
// Visuals lab's visual or the Grid. state.wallMode; see setWallMode. A highlight
// from Zentrale isn't a tab: it plays on the Cues tab, over the cue list
// (state.highlightOnWall; see showHighlight).
const WALL_MODES = ['cues', 'visuals', 'grid'];

const app = express();
const state = createStateManager(config.statePath);
const mpv = new MpvController(config.mpvSocket);

let durationTimer = null;
let isTransitioning = false;
let cueFinished = false; // the live video reached its end (frozen on its last frame)
let wss = null;
let mpvProcess = null;
let led = { configured: !!config.novaHost, available: false, brightness: null };
// Fade to black (fadeToBlack): 0 clear .. 1 black, what mpv shows now, and where it's fading
let black = 0;
let blackTarget = 0;
let fadeTimer = null;
let piSpeakers = null; // what the Pi speakers play, as last read (see syncSpeakers)
const FADE_MS = 1000;
const FADE_STEP_MS = 40;
const matrix = config.hdmiHosts.length ? createMatrix(config.hdmiHosts) : null;
let hdmi = {
  configured: !!matrix,
  available: false,
  sources: config.hdmiSources.map((name) => ({ name, signal: null })),
  current: null, // input number feeding config.hdmiOutput
};
// Live shader visuals (setup/VISUALS.md) and the Grid (grid.js): each has the wall
// while the wall mode is theirs. Playing a visual from the lab switches the wall to
// Visuals (takeScreen).
const lab = createVisualsLab({
  config,
  mpv,
  takeScreen: () => {
    clearDurationTimer();
    grid.release();
    state.updateState({ wallMode: 'visuals', highlightOnWall: null });
  },
  broadcast: () => broadcastState(),
});
const grid = createGrid({ config, mpv, broadcast: () => broadcastState() });
// Event highlights from Zentrale (setup/HIGHLIGHTS.md): one built-in item per
// event of the day, each holding that event's video, toggled onto the wall from
// above the cue list (showHighlight). A swapped video on the wall restarts.
const highlights = createHighlights({
  config,
  state,
  broadcast: () => broadcastState(),
  enrichMedia,
  removeThumbnail,
  getDiskFree,
  // Items of events that aren't on today any more: they and their cues go
  remove: (ids) => {
    const gone = new Set(ids);
    if (gone.has(state.getState().highlightOnWall)) setWallMode('cues');
    state.updateState((s) => ({ ...s, library: s.library.map((m) => (gone.has(m.id) ? { ...m, builtin: false } : m)) }));
    removeMedia(ids);
  },
  onSwap: (mediaId) => {
    const s = state.getState();
    if (s.highlightOnWall === mediaId) showHighlight(mediaId);
    else if (cuesOnWall() && s.playlist[s.currentCueIndex]?.mediaId === mediaId) playCue(s.currentCueIndex);
  },
});
// The dot2 fixtures (setup/DMX.md), each patched from its own start address:
// backdrop's Control fixture, the Visuals fixture (visuals-lab.js) and the Grid
// (grid.js). DMX_FUNCTIONS lists their functions in order; each maps to one
// channel of the universe (0 = unused).
const DMX_FIXTURES = {
  control: ['go', 'back', 'brightness', 'blackout'],
  visuals: lab.DMX_FUNCTIONS,
  grid: gridDmxFunctions,
  strobe: strobeDmxFunctions,
};
// White and stutter strobe over the wall (strobe.js); not while blacked out
const strobe = createStrobe({ mpv, isBlack: () => blackTarget === 1 || black > 0.5 });
const DMX_FUNCTIONS = Object.values(DMX_FIXTURES).flat();
let dmx = {
  configured: config.dmxUniverse !== null,
  receiving: false,
  values: null, // { go, back, brightness, blackout, ...fixture }: 0-255, null for unused functions
  heard: [], // Art-Net on the network in the last 3 s: [{ universe, from }], to find the desk
};

function getDiskFree() {
  try {
    const stat = fs.statfsSync(config.uploadsDir);
    return (stat.bavail ?? 0) * (stat.bsize ?? 4096);
  } catch {
    return 1024 * 1024 * 1024; // Fallback: assume 1GB free
  }
}

function broadcastState() {
  syncSpeakers();
  const s = state.getState();
  const payload = JSON.stringify({
    ...s,
    diskFree: getDiskFree(),
    isTransitioning,
    mpvConnected: mpv.connected,
    led,
    hdmi,
    dmx: { ...dmx, ...getDmxConfig() },
    visual: lab.status(),
    grid: grid.status(),
    blackout: blackTarget === 1,
    speakers: piSpeakers,
  });
  if (wss) {
    wss.clients.forEach((client) => {
      if (client.readyState === 1) client.send(payload);
    });
  }
}

// Adds a small thumbnail (and a video's duration and whether it has sound) in
// the background, then pushes the update
function enrichMedia(item) {
  return analyzeMedia(config.uploadsDir, item).then(({ thumb, duration, hasAudio }) => {
    if (!thumb && duration == null) return;
    const patch = item.type === 'video' ? { thumb, duration, hasAudio } : { thumb };
    state.updateState((s) => ({
      ...s,
      library: s.library.map((m) => (m.id === item.id ? { ...m, ...patch } : m)),
    }));
    broadcastState();
  });
}

function getMediaType(filename) {
  const ext = path.extname(filename).slice(1).toLowerCase();
  return IMAGE_EXT.includes(ext) ? 'image' : 'video';
}

// EPS uploads become PNGs (eps.js); anything else is kept as uploaded.
// Resolves to the stored { filename, size }.
async function storeUpload(filename, size) {
  if (!isEps(filename)) return { filename, size };
  return convertEps(config.uploadsDir, filename);
}

function sanitizeFilename(name) {
  const base = path.basename(name || '');
  return base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').slice(0, 200) || 'unnamed';
}

// Adds a finished phone upload to the library, inside a root folder of that
// name (created on first use so phone uploads don't mix into the root)
async function addRemoteUpload(file, folderName) {
  const { filename, size } = await storeUpload(file.filename, file.size);
  const { originalName } = file;
  let folder = state.getState().folders.find((f) => !f.parentId && f.name === folderName);
  if (!folder) {
    folder = { id: `f-${uuidv4().slice(0, 8)}`, name: folderName, parentId: null };
    const created = folder;
    state.updateState((s) => ({ ...s, folders: [...s.folders, created] }));
  }
  const item = {
    id: filename.slice(0, 32),
    filename,
    originalName,
    type: getMediaType(filename),
    size,
    addedAt: new Date().toISOString(),
    folderId: folder.id,
  };
  state.updateState((s) => ({ ...s, library: [...s.library, item] }));
  broadcastState();
  enrichMedia(item);
  return item;
}

function isValidId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(id);
}

function isValidDisplayMode(m) {
  return ['stretch', 'centered', 'fill'].includes(m);
}

const FRAMING_LIMITS = { offset: 2, minScale: 0.1, maxScale: 4 };

// Centered clips can be moved and resized freely. Filled clips can only slide
// along the side that overflows the panel (fillX/fillY, -1..1 from one edge to
// the other), so they always cover it. Stretched clips never move.
function getCueFraming(settings = {}) {
  const framing = { offsetX: 0, offsetY: 0, scale: 1, alignX: 0, alignY: 0 };
  const mode = settings.displayMode ?? 'fill';
  if (mode === 'centered') {
    framing.offsetX = settings.offsetX ?? 0;
    framing.offsetY = settings.offsetY ?? 0;
    framing.scale = settings.scale ?? 1;
  } else if (mode === 'fill') {
    framing.alignX = settings.fillX ?? 0;
    framing.alignY = settings.fillY ?? 0;
  }
  return framing;
}

// Validates offsetX/offsetY/scale/fillX/fillY in body; returns { framing } or { error }
function parseFraming(body) {
  const framing = {};
  for (const key of ['offsetX', 'offsetY']) {
    if (body[key] === undefined) continue;
    const v = Number(body[key]);
    if (!Number.isFinite(v) || Math.abs(v) > FRAMING_LIMITS.offset) return { error: `Invalid ${key}` };
    framing[key] = v;
  }
  for (const key of ['fillX', 'fillY']) {
    if (body[key] === undefined) continue;
    const v = Number(body[key]);
    if (!Number.isFinite(v) || Math.abs(v) > 1) return { error: `Invalid ${key}` };
    framing[key] = v;
  }
  if (body.scale !== undefined) {
    const v = Number(body.scale);
    if (!Number.isFinite(v) || v < FRAMING_LIMITS.minScale || v > FRAMING_LIMITS.maxScale) return { error: 'Invalid scale' };
    framing.scale = v;
  }
  return { framing };
}

// A video plays with sound only when its cue's speaker toggle is on (and the
// file has an audio track at all). hasAudio null: not probed, so allow it.
function cueHasSound(cue, media) {
  return media?.type === 'video' && media.hasAudio !== false && !!cue?.settings?.sound;
}

function getCuePlaybackOptions(cue, media) {
  const settings = cue.settings || {};
  return {
    mute: !cueHasSound(cue, media),
    loop: settings.loop ?? false,
    displayMode: settings.displayMode ?? 'fill',
    isImage: media.type === 'image',
    freeze: settings.freeze ?? false,
    framing: getCueFraming(settings),
  };
}

function clearDurationTimer() {
  if (durationTimer) {
    clearTimeout(durationTimer);
    durationTimer = null;
  }
}

function clearTransitionLock() {
  isTransitioning = false;
  broadcastState();
}

function wallMode() {
  return state.getState().wallMode ?? 'cues';
}

// The cue list has the wall: the Cues tab, with no highlight over it
function cuesOnWall() {
  return wallMode() === 'cues' && !state.getState().highlightOnWall;
}

// Puts mode on the wall, and takes a highlight off it. Back on the cue list,
// the current cue plays again from the start (or the wall goes dark when none
// is current); while the wall shows Visuals or the Grid, the cue list waits
// where it is.
function setWallMode(mode) {
  const s = state.getState();
  if (mode === wallMode() && !s.highlightOnWall) return;
  clearDurationTimer();
  if (mode !== 'visuals') lab.release();
  if (mode !== 'grid') grid.release();
  state.updateState({ wallMode: mode, highlightOnWall: null });
  if (mode === 'visuals') lab.enter().catch((err) => console.warn('Visuals:', err.message));
  else if (mode === 'grid') grid.enter().catch((err) => console.warn('Grid:', err.message));
  else if (s.currentCueIndex >= 0 && s.currentCueIndex < s.playlist.length) playCue(s.currentCueIndex);
  else mpv.stop().catch((err) => console.warn('mpv stop:', err.message));
  broadcastState();
}

// A highlight from Zentrale straight on the wall, looping, over the cue list:
// a toggle on the control page, so the wall is on the Cues tab. The cue list
// waits where it is; toggling it off, GO, BACK, a cue, STOP or another tab go back.
function showHighlight(id) {
  const media = state.getState().library.find((m) => m.id === id && m.builtin);
  const filePath = media && path.resolve(config.uploadsDir, media.filename);
  if (!filePath || !fs.existsSync(filePath)) return false;
  clearDurationTimer();
  lab.release();
  grid.release();
  state.updateState({ wallMode: 'cues', highlightOnWall: id });
  mpv.loadFile(filePath, { mute: true, loop: true, displayMode: 'fill', isImage: false, freeze: false, framing: getCueFraming() })
    .catch((err) => console.error('mpv loadFile (highlight):', err));
  broadcastState();
  return true;
}

// A cue action (GO, BACK, a cue picked, STOP) brings the wall back to the cue list
function toCues() {
  if (cuesOnWall()) return;
  lab.release();
  grid.release();
  state.updateState({ wallMode: 'cues', highlightOnWall: null });
}

function playCue(index) {
  if (isTransitioning) return;
  const s = state.getState();
  const cue = s.playlist[index];
  // Another tab or a highlight has the wall: the cue list only moves, it plays
  // when the wall comes back to it
  if (!cuesOnWall()) {
    state.updateState({ currentCueIndex: cue ? index : -1 });
    broadcastState();
    return;
  }
  clearDurationTimer();

  if (!cue) {
    mpv.stop().catch((err) => console.warn('mpv stop:', err.message));
    state.updateState({ currentCueIndex: -1 });
    broadcastState();
    return;
  }

  const media = s.library.find((m) => m.id === cue.mediaId);
  if (!media) {
    advance();
    return;
  }

  const filePath = path.resolve(config.uploadsDir, media.filename || '');
  if (!fs.existsSync(filePath)) {
    advance();
    return;
  }

  isTransitioning = true;
  cueFinished = false;
  broadcastState();

  const duration = cue.settings?.duration ?? null;

  mpv.loadFile(filePath, getCuePlaybackOptions(cue, media))
    .then(() => {
      state.updateState({ currentCueIndex: index });
      clearTransitionLock();

      // Stills never end by themselves: advance after their duration
      const holds = media.type !== 'video';
      const sec = duration != null && duration > 0 ? Number(duration) : null;
      if (holds && sec) {
        durationTimer = setTimeout(advance, sec * 1000);
      }
    })
    .catch((err) => {
      console.error('mpv loadFile error:', err);
      clearTransitionLock();
      advance();
    });

  // Safety timeout
  setTimeout(() => {
    if (isTransitioning) clearTransitionLock();
  }, TRANSITION_TIMEOUT_MS);
}

function advance() {
  if (isTransitioning) return;
  const s = state.getState();
  const next = s.currentCueIndex + 1;
  if (next >= s.playlist.length) {
    if (s.playlistLoop && s.playlist.length === 1 && isCurrentCueVideo(s)) {
      restartCurrentCue();
    } else if (s.playlistLoop && s.playlist.length > 0) {
      playCue(0);
    } else {
      mpv.stop().catch((err) => console.warn('mpv stop:', err.message));
      state.updateState({ currentCueIndex: -1 });
      broadcastState();
      clearDurationTimer();
    }
    return;
  }
  playCue(next);
}

function isCurrentCueVideo(s) {
  const cue = s.playlist[s.currentCueIndex];
  return s.library.find((m) => m.id === cue?.mediaId)?.type === 'video';
}

// A one-cue playlist on loop: rewind the file mpv already has open (held on
// its last frame by keep-open) instead of reloading it, so there is no gap.
function restartCurrentCue() {
  const index = state.getState().currentCueIndex;
  cueFinished = false;
  mpv.restart().catch((err) => {
    console.error('mpv restart error:', err);
    playCue(index);
  });
}

function handleFileEnded() {
  if (isTransitioning || !cuesOnWall()) return;
  // A frozen last frame has no more sound: the speakers can go back
  cueFinished = true;
  broadcastState();
  const s = state.getState();
  const cue = s.playlist[s.currentCueIndex];
  if (!cue) return;
  const media = s.library.find((m) => m.id === cue.mediaId);
  if (!media || media.type !== 'video') return;
  const loop = cue.settings?.loop ?? false;
  if (loop) return;
  const freeze = cue.settings?.freeze ?? false;
  if (freeze) return;
  advance();
}

// mpv events
mpv.on('file-ended', handleFileEnded);
mpv.onReconnect(() => {
  const s = state.getState();
  if (black > 0) mpv.setBlack(black).catch(() => {});
  if (wallMode() === 'visuals') lab.enter().catch((err) => console.warn('Visuals:', err.message));
  else if (wallMode() === 'grid') grid.enter().catch((err) => console.warn('Grid:', err.message));
  else if (s.highlightOnWall) showHighlight(s.highlightOnWall);
  else if (s.currentCueIndex >= 0 && s.currentCueIndex < s.playlist.length) {
    playCue(s.currentCueIndex);
  }
});

// Ensure uploads dir exists
fs.mkdirSync(config.uploadsDir, { recursive: true });

highlights.start();

// Visuals used to live in the library and cue list (an earlier test build);
// they're in the Visuals lab now, so drop those entries
{
  const s = state.getState();
  if (s.library.some((m) => m.type === 'visual')) {
    const gone = new Set(s.library.filter((m) => m.type === 'visual').map((m) => m.id));
    const playlist = s.playlist.filter((c) => !gone.has(c.mediaId));
    const library = s.library.filter((m) => !gone.has(m.id));
    const folders = s.folders.filter((f) => f.id !== 'f-visuals' || library.some((m) => m.folderId === f.id));
    state.updateState({ library, playlist, folders, currentCueIndex: -1 });
  }
}

// The Visuals cue (an earlier build) is gone: the wall's Visuals tab took its
// place. Its library item and cues go; if it was on the wall, Visuals stays there.
{
  const s = state.getState();
  if (s.library.some((m) => m.type === 'visuals')) {
    const gone = new Set(s.library.filter((m) => m.type === 'visuals').map((m) => m.id));
    const current = s.playlist[s.currentCueIndex];
    const playlist = s.playlist.filter((c) => !gone.has(c.mediaId));
    const library = s.library.filter((m) => !gone.has(m.id));
    const onVisuals = current && gone.has(current.mediaId);
    state.updateState({
      library,
      playlist,
      currentCueIndex: current && !onVisuals ? playlist.findIndex((c) => c.id === current.id) : -1,
      ...(onVisuals ? { wallMode: 'visuals' } : {}),
    });
  }
  // A restart keeps the wall's tab (state.js) but drops a highlight
  if (!WALL_MODES.includes(state.getState().wallMode)) state.updateState({ wallMode: 'cues' });
  state.updateState({ highlightOnWall: null });
}

// Backfill thumbnails for media uploaded before thumbnails existed, and whether
// older videos have sound, one at a time
(async () => {
  for (const item of state.getState().library) {
    if (!item.thumb) await enrichMedia(item);
    else if (item.type === 'video' && item.hasAudio === undefined) {
      const hasAudio = await probeAudio(config.uploadsDir, item);
      state.updateState((s) => ({
        ...s,
        library: s.library.map((m) => (m.id === item.id ? { ...m, hasAudio } : m)),
      }));
      broadcastState();
    }
  }
})();

// Multer
const storage = multer.diskStorage({
  destination: config.uploadsDir,
  filename: (req, file, cb) => {
    const safe = sanitizeFilename(file.originalname);
    const id = uuidv4().replace(/-/g, '');
    cb(null, `${id}-${safe}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: config.maxFileSize },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).slice(1).toLowerCase();
    if (ALLOWED_EXT.includes(ext)) cb(null, true);
    else cb(new Error(`Format not allowed: ${ext}`));
  },
});

app.use(express.json());

const remoteUpload = config.remoteUploadPort
  ? createRemoteUpload({
    config,
    allowedExt: ALLOWED_EXT,
    getDiskFree,
    sanitizeFilename,
    addToLibrary: addRemoteUpload,
  })
  : null;
if (remoteUpload) app.use('/api/remote-upload', remoteUpload.controlRouter);
else app.get('/api/remote-upload', (req, res) => res.json({ disabled: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/visuals/thumbs', express.static(path.join(visuals.BUILTIN_DIR, 'thumbs')));
app.use('/api/visuals', lab.router);
app.use('/api/grid', grid.router);
app.get('/visuals', (req, res) => res.sendFile(path.join(__dirname, 'public', 'visuals.html')));
app.get('/grid', (req, res) => res.sendFile(path.join(__dirname, 'public', 'grid.html')));

// --- Fade to black: a black layer over whatever the wall shows. It stays
// until faded back in, also across cue changes and tab switches ---

function fadeToBlack(on) {
  blackTarget = on ? 1 : 0;
  broadcastState();
  if (fadeTimer) return; // the running fade turns around
  fadeTimer = setInterval(() => {
    const step = FADE_STEP_MS / FADE_MS;
    black = blackTarget > black ? Math.min(blackTarget, black + step) : Math.max(blackTarget, black - step);
    mpv.setBlack(black).catch(() => {});
    if (black === blackTarget) {
      clearInterval(fadeTimer);
      fadeTimer = null;
    }
  }, FADE_STEP_MS);
}

app.put('/api/blackout', (req, res) => {
  const { on } = req.body ?? {};
  if (typeof on !== 'boolean') return res.status(400).json({ error: 'on must be true or false' });
  fadeToBlack(on);
  res.json({ blackout: on });
});

// The wall's tab: cues, visuals or grid, for every page at once
app.put('/api/wall', (req, res) => {
  const { mode } = req.body ?? {};
  if (!WALL_MODES.includes(mode)) return res.status(400).json({ error: `mode must be ${WALL_MODES.join(', ')}` });
  setWallMode(mode);
  res.json({ wallMode: wallMode() });
});
app.get(/^\/uploads\/.+/, (req, res) => {
  // req.path keeps percent-encoding, so decode it before hitting the disk —
  // otherwise a filename with a space (or #, etc.) is looked up with a literal
  // "%20" and 404s, which breaks its preview in the control UI.
  let requested;
  try {
    requested = decodeURIComponent(req.path.replace(/^\/uploads\/?/, '') || '');
  } catch {
    return res.status(400).send('Bad request');
  }
  const filePath = path.join(config.uploadsDir, requested);
  const resolved = path.resolve(filePath);
  const uploadsResolved = path.resolve(config.uploadsDir);
  if (!resolved.startsWith(uploadsResolved + path.sep) && resolved !== uploadsResolved) {
    return res.status(403).send('Forbidden');
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return res.status(404).send('Not found');
  }
  res.sendFile(resolved);
});

app.get('/', (req, res) => res.redirect('/control'));
app.get('/control', (req, res) => res.sendFile(path.join(__dirname, 'public', 'control.html')));

// API
app.post('/api/upload', (req, res) => {
  const free = getDiskFree();
  if (free < config.minFreeDisk) {
    return res.status(507).json({ error: 'Insufficient disk space' });
  }
  upload.single('file')(req, res, async (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large' });
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file' });
    let stored;
    try {
      stored = await storeUpload(req.file.filename, req.file.size);
    } catch (e) {
      return res.status(415).json({ error: e.message });
    }

    const id = path.basename(stored.filename).slice(0, 32);
    const item = {
      id,
      filename: stored.filename,
      originalName: req.file.originalname,
      type: getMediaType(stored.filename),
      size: stored.size,
      addedAt: new Date().toISOString(),
      folderId: null,
    };
    const folderId = req.query.folder;
    if (folderId && state.getState().folders.some((f) => f.id === folderId)) item.folderId = folderId;
    state.updateState((s) => ({
      ...s,
      library: [...s.library, item],
    }));
    broadcastState();
    res.json(item);
    enrichMedia(item);
  });
});

app.get('/api/highlights', (req, res) => res.json(highlights.status()));
// The toggle above the cue list: the highlight on the wall, or (again) back to the cues
app.post('/api/highlights/:id/toggle', (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).json({ error: 'Invalid ID' });
  const on = state.getState().highlightOnWall === req.params.id;
  if (on) setWallMode('cues');
  else if (!showHighlight(req.params.id)) return res.status(404).json({ error: 'Not found' });
  res.json({ wallMode: wallMode() });
});

app.get('/api/library', (req, res) => {
  res.json(state.getState().library);
});

// Deletes media files (and their thumbnails), drops their cues, and keeps playback sane
function removeMedia(ids, extra = {}) {
  const s = state.getState();
  // Built-in items stay; a deleted folder drops them at the top
  const kept = new Set(s.library.filter((m) => m.builtin).map((m) => m.id));
  const gone = new Set(ids.filter((id) => !kept.has(id)));
  for (const item of s.library) {
    if (!gone.has(item.id)) continue;
    const filePath = path.join(config.uploadsDir, item.filename);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (e) {
      console.error('Delete file error:', e);
    }
    removeThumbnail(config.uploadsDir, item);
  }

  const library = s.library.filter((m) => !gone.has(m.id))
    .map((m) => (m.builtin && ids.includes(m.id) ? { ...m, folderId: null } : m));
  const playlist = s.playlist.filter((c) => !gone.has(c.mediaId));
  const current = s.playlist[s.currentCueIndex];
  const wasPlayingDeleted = current && gone.has(current.mediaId);

  if (wasPlayingDeleted) {
    // Continue with the first surviving cue after the deleted one
    const nextIdx = s.playlist.slice(0, s.currentCueIndex).filter((c) => !gone.has(c.mediaId)).length;
    state.updateState({ ...extra, library, playlist, currentCueIndex: -1 });
    if (nextIdx < playlist.length) {
      playCue(nextIdx);
    } else {
      mpv.stop().catch((err) => console.warn('mpv stop:', err.message));
      clearDurationTimer();
    }
  } else {
    const currentCueIndex = current ? playlist.findIndex((c) => c.id === current.id) : -1;
    state.updateState({ ...extra, library, playlist, currentCueIndex });
  }
  broadcastState();
}

app.delete('/api/library/:id', (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).json({ error: 'Invalid ID' });
  const s = state.getState();
  const item = s.library.find((m) => m.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  if (item.builtin) return res.status(403).json({ error: 'Built-in items can\'t be deleted' });
  removeMedia([req.params.id]);
  res.status(204).send();
});

// Rename and/or move a library item. Only the display name changes; the file on disk,
// its thumbnail and every cue keep pointing at the same id, so nothing breaks.
app.patch('/api/library/:id', (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).json({ error: 'Invalid ID' });
  const s = state.getState();
  const item = s.library.find((m) => m.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });

  const patch = {};
  if (req.body.name !== undefined) {
    const name = cleanName(req.body.name);
    if (!name) return res.status(400).json({ error: 'Name required' });
    patch.originalName = name;
  }
  if (req.body.folderId !== undefined && !item.builtin) { // built-in items stay out of folders
    const folderId = req.body.folderId || null;
    if (folderId && !s.folders.some((f) => f.id === folderId)) return res.status(404).json({ error: 'Folder not found' });
    patch.folderId = folderId;
  }
  const updated = { ...item, ...patch };
  state.updateState((st) => ({ ...st, library: st.library.map((m) => (m.id === item.id ? updated : m)) }));
  broadcastState();
  res.json(updated);
});

// --- Library folders (virtual: they only exist in state, files stay flat in uploads/) ---

function cleanName(name) {
  return typeof name === 'string' ? name.replace(/[\x00-\x1f]/g, '').trim().slice(0, 200) : '';
}

// Folder ids of `id` and everything nested below it
function folderSubtree(folders, id) {
  const ids = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of folders) {
      if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) {
        ids.add(f.id);
        grew = true;
      }
    }
  }
  return ids;
}

app.post('/api/folders', (req, res) => {
  const name = cleanName(req.body.name);
  if (!name) return res.status(400).json({ error: 'Name required' });
  const parentId = req.body.parentId || null;
  const s = state.getState();
  if (parentId && !s.folders.some((f) => f.id === parentId)) return res.status(404).json({ error: 'Parent folder not found' });
  const folder = { id: `f-${uuidv4().slice(0, 8)}`, name, parentId };
  state.updateState((st) => ({ ...st, folders: [...st.folders, folder] }));
  broadcastState();
  res.status(201).json(folder);
});

app.patch('/api/folders/:id', (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).json({ error: 'Invalid ID' });
  const s = state.getState();
  const folder = s.folders.find((f) => f.id === req.params.id);
  if (!folder) return res.status(404).json({ error: 'Not found' });

  const patch = {};
  if (req.body.name !== undefined) {
    const name = cleanName(req.body.name);
    if (!name) return res.status(400).json({ error: 'Name required' });
    patch.name = name;
  }
  if (req.body.parentId !== undefined) {
    const parentId = req.body.parentId || null;
    if (parentId && !s.folders.some((f) => f.id === parentId)) return res.status(404).json({ error: 'Parent folder not found' });
    if (parentId && folderSubtree(s.folders, folder.id).has(parentId)) {
      return res.status(400).json({ error: "Can't move a folder into itself" });
    }
    patch.parentId = parentId;
  }
  const updated = { ...folder, ...patch };
  state.updateState((st) => ({ ...st, folders: st.folders.map((f) => (f.id === folder.id ? updated : f)) }));
  broadcastState();
  res.json(updated);
});

// Deletes the folder, its subfolders and every file inside (and those files' cues)
app.delete('/api/folders/:id', (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).json({ error: 'Invalid ID' });
  const s = state.getState();
  if (!s.folders.some((f) => f.id === req.params.id)) return res.status(404).json({ error: 'Not found' });
  const subtree = folderSubtree(s.folders, req.params.id);
  const mediaIds = s.library.filter((m) => m.folderId && subtree.has(m.folderId)).map((m) => m.id);
  removeMedia(mediaIds, { folders: s.folders.filter((f) => !subtree.has(f.id)) });
  res.status(204).send();
});

app.get('/api/playlist', (req, res) => res.json(state.getState().playlist));
app.get('/api/state', (req, res) => res.json({ ...state.getState(), diskFree: getDiskFree() }));

// Playback position of the live video, for the control page's preview to follow
app.get('/api/position', async (req, res) => {
  if (!mpv.connected) return res.json({ position: null });
  try {
    const position = await mpv.getProperty('time-pos');
    res.json({ position: typeof position === 'number' ? position : null });
  } catch {
    res.json({ position: null }); // idle: mpv has no time-pos
  }
});

// A still of what mpv is actually showing, for the Live monitor's panel inset.
// Shared between clients and taken at most once a second.
const SCREENSHOT_PATH = path.join(require('os').tmpdir(), 'backdrop-panel.jpg');
const SCREENSHOT_MAX_AGE_MS = 900;
let screenshot = { at: 0, pending: null };

function takeScreenshot() {
  if (Date.now() - screenshot.at < SCREENSHOT_MAX_AGE_MS) return Promise.resolve(true);
  if (!screenshot.pending) {
    // A visual's (or the Grid's) source is 16x16, so its 'video' shot would be too: take the output
    screenshot.pending = mpv.screenshotToFile(SCREENSHOT_PATH, wallMode() !== 'cues' ? 'window' : 'video')
      .then(() => { screenshot.at = Date.now(); return true; })
      .catch(() => false)
      .finally(() => { screenshot.pending = null; });
  }
  return screenshot.pending;
}

app.get('/api/screenshot', async (req, res) => {
  if (!mpv.connected || !(await takeScreenshot())) return res.status(204).send();
  res.set('Cache-Control', 'no-store');
  res.sendFile(SCREENSHOT_PATH, (err) => {
    if (err && !res.headersSent) res.status(204).send();
  });
});

app.put('/api/settings', (req, res) => {
  const { playlistLoop } = req.body;
  if (typeof playlistLoop !== 'boolean') return res.status(400).json({ error: 'playlistLoop must be boolean' });
  state.updateState({ playlistLoop });
  broadcastState();
  res.json(state.getState());
});

app.post('/api/playlist', (req, res) => {
  const { mediaId, settings = {} } = req.body;
  if (!mediaId || !isValidId(mediaId)) return res.status(400).json({ error: 'mediaId required' });
  const s = state.getState();
  if (!s.library.some((m) => m.id === mediaId)) return res.status(404).json({ error: 'Media not found' });
  const id = `cue-${uuidv4().slice(0, 8)}`;
  const cue = {
    id,
    mediaId,
    settings: {
      loop: settings.loop ?? false,
      displayMode: settings.displayMode ?? 'fill',
      duration: settings.duration ?? null,
      freeze: settings.freeze ?? false,
    },
  };
  state.updateState((s) => ({ ...s, playlist: [...s.playlist, cue] }));
  broadcastState();
  res.status(201).json(cue);
});

app.post('/api/playlist/upload', (req, res) => {
  const free = getDiskFree();
  if (free < config.minFreeDisk) {
    return res.status(507).json({ error: 'Insufficient disk space' });
  }
  upload.single('file')(req, res, async (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large' });
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file' });
    let stored;
    try {
      stored = await storeUpload(req.file.filename, req.file.size);
    } catch (e) {
      return res.status(415).json({ error: e.message });
    }

    const id = path.basename(stored.filename).slice(0, 32);
    const item = {
      id,
      filename: stored.filename,
      originalName: req.file.originalname,
      type: getMediaType(stored.filename),
      size: stored.size,
      addedAt: new Date().toISOString(),
      playlistOnly: true,
    };
    const cueId = `cue-${uuidv4().slice(0, 8)}`;
    const cue = {
      id: cueId,
      mediaId: id,
      settings: { loop: false, displayMode: 'fill', duration: null, freeze: false },
    };
    state.updateState((s) => ({
      ...s,
      library: [...s.library, item],
      playlist: [...s.playlist, cue],
    }));
    broadcastState();
    res.status(201).json({ item, cue });
    enrichMedia(item);
  });
});

// Must be registered before /api/playlist/:cueId, or "reorder" is taken as a cue ID
app.put('/api/playlist/reorder', (req, res) => {
  const ids = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'Array of IDs required' });
  if (ids.some((id) => !isValidId(id))) return res.status(400).json({ error: 'Invalid cue ID in reorder' });
  const s = state.getState();
  const byId = new Map(s.playlist.map((c) => [c.id, c]));
  const playlist = ids.map((id) => byId.get(id)).filter(Boolean);
  if (playlist.length !== s.playlist.length) return res.status(400).json({ error: 'Invalid reorder' });
  const currentCue = s.playlist[s.currentCueIndex];
  const newIdx = currentCue ? playlist.findIndex((c) => c.id === currentCue.id) : -1;
  state.updateState({ playlist, currentCueIndex: newIdx });
  broadcastState();
  res.json(playlist);
});

app.put('/api/playlist/:cueId', (req, res) => {
  if (!isValidId(req.params.cueId)) return res.status(400).json({ error: 'Invalid cue ID' });
  const s = state.getState();
  const idx = s.playlist.findIndex((c) => c.id === req.params.cueId);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const { loop, displayMode, duration, freeze, sound } = req.body;
  const { framing, error } = parseFraming(req.body);
  if (error) return res.status(400).json({ error });
  const cue = { ...s.playlist[idx] };
  const before = cue.settings || {};
  cue.settings = { ...before, ...framing };
  if (loop !== undefined) cue.settings.loop = !!loop;
  if (freeze !== undefined) cue.settings.freeze = !!freeze;
  if (sound !== undefined) cue.settings.sound = !!sound;
  if (displayMode !== undefined) {
    if (!isValidDisplayMode(displayMode)) return res.status(400).json({ error: 'Invalid displayMode' });
    cue.settings.displayMode = displayMode;
  }
  if (duration !== undefined) {
    const d = duration === null || duration === '' ? null : Number(duration);
    if (d !== null && (isNaN(d) || d < 0)) return res.status(400).json({ error: 'Invalid duration' });
    cue.settings.duration = d;
  }
  const playlist = [...s.playlist];
  playlist[idx] = cue;
  state.updateState({ playlist });

  // Only the framing changed: move the picture in place instead of reloading
  const needsReload = ['loop', 'freeze', 'displayMode', 'duration']
    .some((k) => (cue.settings[k] ?? null) !== (before[k] ?? null));
  // While another tab or a highlight has the wall, the cue shows its new settings when it plays
  if (!cuesOnWall()) {
    // nothing
  } else if (idx === s.currentCueIndex && !needsReload) {
    mpv.setFraming(getCueFraming(cue.settings)).catch(console.error);
    // The speaker toggle (un)mutes the live video in place
    const media = s.library.find((m) => m.id === cue.mediaId);
    mpv.setProperty('mute', !cueHasSound(cue, media)).catch(console.error);
  } else if (idx === s.currentCueIndex) {
    const media = s.library.find((m) => m.id === cue.mediaId);
    if (media) {
      const filePath = path.resolve(config.uploadsDir, media.filename);
      if (fs.existsSync(filePath)) {
        cueFinished = false;
        mpv.loadFile(filePath, getCuePlaybackOptions(cue, media)).catch(console.error);
      }
    }
  }
  broadcastState();
  res.json(cue);
});

// Live preview while dragging a clip around: moves the picture on the panel
// without saving. The final position is saved with PUT /api/playlist/:cueId.
app.post('/api/playlist/:cueId/framing', (req, res) => {
  if (!isValidId(req.params.cueId)) return res.status(400).json({ error: 'Invalid cue ID' });
  const s = state.getState();
  const cue = s.playlist.find((c) => c.id === req.params.cueId);
  if (!cue) return res.status(404).json({ error: 'Not found' });
  const { framing, error } = parseFraming(req.body);
  if (error) return res.status(400).json({ error });
  if (s.playlist[s.currentCueIndex]?.id !== cue.id) return res.json({ live: false });
  mpv.setFraming(getCueFraming({ ...cue.settings, ...framing }))
    .then(() => res.json({ live: true }))
    .catch((err) => res.status(502).json({ error: err.message }));
});

app.delete('/api/playlist/:cueId', (req, res) => {
  if (!isValidId(req.params.cueId)) return res.status(400).json({ error: 'Invalid cue ID' });
  const s = state.getState();
  const idx = s.playlist.findIndex((c) => c.id === req.params.cueId);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const mediaId = s.playlist[idx].mediaId;
  const playlist = s.playlist.filter((c) => c.id !== req.params.cueId);
  let currentCueIndex = s.currentCueIndex;

  let library = s.library;
  const media = s.library.find((m) => m.id === mediaId);
  if (media?.playlistOnly && !playlist.some((c) => c.mediaId === mediaId)) {
    const filePath = path.join(config.uploadsDir, media.filename);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (e) {
      console.error('Delete playlist-only file error:', e);
    }
    removeThumbnail(config.uploadsDir, media);
    library = s.library.filter((m) => m.id !== mediaId);
  }

  if (s.currentCueIndex === idx) {
    if (playlist.length > 0) {
      currentCueIndex = -1;
      playCue(Math.min(idx, playlist.length - 1));
    } else {
      mpv.stop().catch((err) => console.warn('mpv stop:', err.message));
      clearDurationTimer();
      currentCueIndex = -1;
    }
  } else if (s.currentCueIndex > idx) {
    currentCueIndex = s.currentCueIndex - 1;
  }
  state.updateState({ library, playlist, currentCueIndex });
  broadcastState();
  res.status(204).send();
});

// GO: the next cue, or stop / wrap around after the last one
function goNext() {
  toCues();
  const s = state.getState();
  const next = s.currentCueIndex + 1;
  if (next >= s.playlist.length) {
    if (s.playlistLoop && s.playlist.length > 0) {
      playCue(0);
    } else {
      mpv.stop().catch((err) => console.warn('mpv stop:', err.message));
      clearDurationTimer();
      state.updateState({ currentCueIndex: -1 });
    }
  } else {
    playCue(next);
  }
  broadcastState();
}

// BACK: the previous cue. From the first cue it wraps to the last one when the
// playlist loops (otherwise restarts it); when stopped it goes to the last cue.
function goBack() {
  toCues();
  const s = state.getState();
  if (!s.playlist.length) return;
  const i = s.currentCueIndex;
  if (i > 0) playCue(i - 1);
  else if (i === 0) playCue(s.playlistLoop ? s.playlist.length - 1 : 0);
  else playCue(s.playlist.length - 1);
  broadcastState();
}

app.post('/api/go', (req, res) => {
  goNext();
  res.status(204).send();
});

app.post('/api/back', (req, res) => {
  goBack();
  res.status(204).send();
});

app.post('/api/go/:cueId', (req, res) => {
  if (!isValidId(req.params.cueId)) return res.status(400).json({ error: 'Invalid cue ID' });
  const s = state.getState();
  const idx = s.playlist.findIndex((c) => c.id === req.params.cueId);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  toCues();
  playCue(idx);
  broadcastState();
  res.status(204).send();
});

app.post('/api/stop', (req, res) => {
  toCues();
  mpv.stop().catch((err) => console.warn('mpv stop:', err.message));
  clearDurationTimer();
  state.updateState({ currentCueIndex: -1 });
  broadcastState();
  res.status(204).send();
});

// Bluetooth pairing control (remote Pi)
function sshCommand(cmd) {
  return new Promise((resolve, reject) => {
    if (!config.btHost) return reject(new Error('BT_HOST not configured'));
    const args = ['-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=5'];
    let bin = 'ssh';
    const fullArgs = [];
    if (config.btPassword) {
      bin = 'sshpass';
      fullArgs.push('-p', config.btPassword);
      fullArgs.push('ssh', ...args);
    } else {
      fullArgs.push(...args);
    }
    fullArgs.push(`${config.btUser}@${config.btHost}`, cmd);
    execFile(bin, fullArgs, { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve(stdout.trim());
    });
  });
}

app.get('/api/bluetooth/status', async (req, res) => {
  if (!config.btHost) return res.json({ available: false });
  try {
    const out = await sshCommand('bluetoothctl show | grep Discoverable:');
    const discoverable = out.includes('yes');
    res.json({ available: true, discoverable });
  } catch {
    res.json({ available: false });
  }
});

app.post('/api/bluetooth/pairing', async (req, res) => {
  if (!config.btHost) return res.status(501).json({ error: 'BT_HOST not configured' });
  const { enabled } = req.body;
  const onOff = enabled ? 'on' : 'off';
  try {
    // pairable too, or new phones see the Pi but can't pair
    await sshCommand(`bluetoothctl pairable ${onOff} && bluetoothctl discoverable ${onOff}`);
    res.json({ discoverable: !!enabled });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Pi speakers source: snapclient (backdrop), raspotify (Spotify Connect) and
// bluealsa-aplay (Bluetooth) all run all the time, each through its own ALSA
// softvol control on the Pi's sound card (setup/SETUP.md). Picking a source
// turns its control up and the others to zero, so Spotify stays connected.
// bhf is in the audio group, so amixer needs no sudo.
const PI_SOURCES = {
  backdrop: 'Backdrop',
  spotify: 'Spotify',
  bluetooth: 'Bluetooth',
};
const PI_MIXER = 'amixer -c CODEC';

async function piAudioSource() {
  piSpeakers = await readPiAudioSource();
  return piSpeakers;
}

async function setPiAudioSource(source) {
  const control = PI_SOURCES[source];
  const levels = Object.values(PI_SOURCES).map((c) => `${PI_MIXER} -q sset ${c} ${c === control ? '100%' : '0%'}`);
  await sshCommand(levels.join(' && '));
  return piAudioSource();
}

async function readPiAudioSource() {
  // sget fails for a control that doesn't exist yet, so always succeed
  const out = await sshCommand(Object.values(PI_SOURCES)
    .map((c) => `echo "${c} $(${PI_MIXER} sget ${c} 2>/dev/null | grep -o '\\[[0-9]*%\\]' | head -1)"`)
    .join('; '));
  const on = Object.keys(PI_SOURCES).filter((key) => {
    const line = out.split('\n').find((l) => l.startsWith(`${PI_SOURCES[key]} `)) || '';
    const pct = Number((line.match(/\[(\d+)%\]/) || [])[1]);
    return pct > 0;
  });
  // several up means they play over each other: show it as mixed
  return on.length === 1 ? on[0] : on.length ? 'mixed' : null;
}

app.get('/api/pi-audio/status', async (req, res) => {
  if (!config.btHost) return res.json({ available: false });
  try {
    res.json({ available: true, source: await piAudioSource() });
  } catch {
    res.json({ available: false });
  }
});

app.post('/api/pi-audio/source', async (req, res) => {
  if (!config.btHost) return res.status(501).json({ error: 'BT_HOST not configured' });
  if (!PI_SOURCES[req.body.source]) return res.status(400).json({ error: `source must be one of ${Object.keys(PI_SOURCES).join(', ')}` });
  // Picked by hand while a sound cue has the speakers: leave them as picked
  if (soundTake) soundTake.manual = true;
  try {
    const source = await speakersJob(() => setPiAudioSource(req.body.source));
    res.json({ source });
    broadcastState();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Sound cues: videos play muted unless their cue's speaker toggle is on. Only
// while such a cue is on the wall do the Pi speakers play backdrop; once it's
// off the wall they go back to what they played before (Spotify, unless that
// was Bluetooth), so Spotify stays the speakers' everyday source.
// Called from broadcastState, which runs after every change to the wall.
let soundTake = null; // { restore, manual } while a sound cue has the speakers
let soundReleaseTimer = null;
let speakersQueue = Promise.resolve();
// Snapcast buffers about a second, so let the end of the sound play out
const SOUND_RELEASE_MS = 1500;

// One SSH switch at a time, in order
function speakersJob(fn) {
  const job = speakersQueue.then(fn);
  speakersQueue = job.catch(() => {});
  return job;
}

function soundCueOnWall() {
  if (!cuesOnWall() || isTransitioning || cueFinished) return false;
  const s = state.getState();
  const cue = s.playlist[s.currentCueIndex];
  return !!cue && cueHasSound(cue, s.library.find((m) => m.id === cue.mediaId));
}

function syncSpeakers() {
  if (!config.btHost) return;
  if (soundCueOnWall()) {
    clearTimeout(soundReleaseTimer);
    soundReleaseTimer = null;
    if (soundTake) return;
    const take = { restore: 'spotify', manual: false };
    soundTake = take;
    speakersJob(async () => {
      const before = await piAudioSource();
      if (before === 'bluetooth') take.restore = 'bluetooth';
      if (before !== 'backdrop' && !take.manual && soundTake === take) {
        await setPiAudioSource('backdrop');
        broadcastState();
      }
    }).catch((err) => console.warn('Speakers to backdrop:', err.message));
  } else if (soundTake && !soundReleaseTimer) {
    soundReleaseTimer = setTimeout(() => {
      soundReleaseTimer = null;
      if (soundCueOnWall()) return;
      const take = soundTake;
      soundTake = null;
      if (take.manual) return;
      speakersJob(() => setPiAudioSource(take.restore))
        .then(() => broadcastState())
        .catch((err) => console.warn(`Speakers back to ${take.restore}:`, err.message));
    }, SOUND_RELEASE_MS);
  }
}

// LED panel brightness via the NovaStar controller (see setup/NOVASTAR.md)
let ledTarget = null;
let ledJob = null;

function novaRequest(readWrite, params) {
  return new Promise((resolve, reject) => {
    const q = new URLSearchParams({ ReadWrite: String(readWrite), DevidIndex: '0', ...params });
    q.append('anticache', String(Math.floor(Math.random() * 1e4)));
    q.append('_', String(Date.now())); // must come after anticache or the controller ignores writes
    const req = http.get(`http://${config.novaHost}/leds.cgi?${q}`, { timeout: 4000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error('Bad response from LED controller'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('LED controller timed out')));
    req.on('error', reject);
  });
}

async function readLedBrightness() {
  const r = await novaRequest(0, { abaa: 0 });
  const n = parseInt(r.abaa, 10);
  if (r.ERRC !== '0' || !Number.isFinite(n)) throw new Error(`LED controller error ${r.ERRC}`);
  return n;
}

function setLed(available, brightness) {
  if (led.available === available && led.brightness === brightness) return;
  led = { ...led, available, brightness };
  broadcastState();
}

async function pollLed() {
  if (!config.novaHost || ledJob) return;
  try {
    const n = await readLedBrightness();
    if (!ledJob) setLed(true, n);
  } catch {
    if (!ledJob) setLed(false, led.brightness);
  }
}

// Applies the latest requested brightness. The controller replies OK even when it
// drops a write, so every write is read back and retried.
async function runLedWrites() {
  while (ledTarget !== null) {
    const want = ledTarget;
    let got = null;
    for (let i = 0; i < 3 && got !== want && ledTarget === want; i++) {
      await novaRequest(1, { abaa: want });
      got = await readLedBrightness();
    }
    setLed(true, got);
    if (ledTarget === want) {
      ledTarget = null;
      if (got !== want) throw new Error('LED controller did not apply the brightness');
    }
  }
}

// Queues a brightness write; resolves once the controller has applied the latest one
function setLedBrightness(value) {
  ledTarget = value;
  if (!ledJob) {
    ledJob = runLedWrites().finally(() => { ledJob = null; });
  }
  return ledJob.catch((err) => {
    ledTarget = null;
    if (err.code) setLed(false, led.brightness); // network error: controller unreachable
    throw err;
  });
}

app.put('/api/led/brightness', async (req, res) => {
  if (!config.novaHost) return res.status(501).json({ error: 'NOVA_HOST not configured' });
  const value = Number(req.body?.brightness);
  if (!Number.isInteger(value) || value < 0 || value > 100) {
    return res.status(400).json({ error: 'brightness must be an integer 0-100' });
  }
  try {
    await setLedBrightness(value);
    res.json(led);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

if (config.novaHost) {
  // Picks up changes made on the controller itself; skipped while nobody is watching
  setInterval(() => {
    if (wss && wss.clients.size > 0) pollLed();
  }, 10000);
}

// HDMI matrix routing via the ezcoo EZ-MX44HAS2 (see setup/HDMI-MATRIX.md)
let hdmiPolling = false;

function setHdmi(patch) {
  const next = { ...hdmi, ...patch };
  if (JSON.stringify(next) === JSON.stringify(hdmi)) return;
  hdmi = next;
  broadcastState();
}

function hdmiFromStatus({ routes, inputLink }) {
  return {
    available: true,
    current: routes[config.hdmiOutput - 1] ?? hdmi.current,
    sources: hdmi.sources.map((src, i) => ({ ...src, signal: inputLink?.[i] ?? src.signal })),
  };
}

async function pollHdmi() {
  if (!matrix || hdmiPolling) return;
  hdmiPolling = true;
  try {
    setHdmi(hdmiFromStatus(await matrix.status()));
  } catch {
    setHdmi({ available: false });
  } finally {
    hdmiPolling = false;
  }
}

// Picks the source shown on the LED wall (matrix output config.hdmiOutput)
app.put('/api/hdmi/source', async (req, res) => {
  if (!matrix) return res.status(501).json({ error: 'HDMI_HOST not configured' });
  const input = Number(req.body?.input);
  if (!Number.isInteger(input) || input < 1 || input > hdmi.sources.length) {
    return res.status(400).json({ error: `input must be 1-${hdmi.sources.length}` });
  }
  try {
    const routes = await matrix.route(config.hdmiOutput, input);
    setHdmi(hdmiFromStatus({ routes }));
    if (hdmi.current !== input) return res.status(502).json({ error: 'HDMI matrix did not switch' });
    res.json(hdmi);
  } catch (err) {
    setHdmi({ available: false });
    res.status(502).json({ error: err.message });
  }
});

if (matrix) {
  // The matrix never pushes changes (front panel, IR, web UI), so poll while someone is watching
  setInterval(() => {
    if (wss && wss.clients.size > 0) pollHdmi();
  }, 10000);
}

// DMX control over Art-Net (see setup/DMX.md). The universe is set in the DMX menu
// (state.dmxConfig.universe, default DMX_UNIVERSE from .env); the channel
// of each function is set in the UI (state.dmxConfig, defaults from .env), mostly as
// the start address of a fixture (DMX_FIXTURES). Control: go = next cue, back =
// previous cue, brightness = LED brightness (0-255 -> 0-100 %); then the Visuals
// fixture (visuals-lab.js applyDmx).
// GO and BACK fire once when their channel rises past half; brightness follows the
// fader only when it moves, so the UI can still set it while the fader rests.
const DMX_ON = 128;
const DMX_TIMEOUT_MS = 3000; // Art-Net senders repeat at least every 4 s, nodes usually ~40x/s
const DMX_UI_MS = 200; // the UI follows the channels at most this often
let dmxLastPacket = 0;
let dmxLast = null; // previous frame's values; null primes on the next frame
let dmxUiTimer = null;

function getDmxConfig() {
  const a = config.dmxAddress;
  let saved = state.getState().dmxConfig?.channels ?? {};
  // Saved before the fixture had Colour and Control 1-3: lay the visuals channels out
  // again from the saved select channel, in the new order
  if ('control' in saved && !('colour' in saved)) {
    const { control, ...rest } = saved;
    saved = rest;
    if (saved.visual) lab.DMX_FUNCTIONS.forEach((fn, i) => { saved[fn] = Math.min(512, saved.visual + i); });
    else lab.DMX_FUNCTIONS.forEach((fn) => delete saved[fn]);
  }
  // Saved as one big fixture (GO, BACK, dimmer, cells): the Control fixture stays at
  // GO, the Visuals fixture follows right after it
  if ('seg1' in saved || 'dimmer' in saved) {
    const go = saved.go;
    saved = {};
    if (go) {
      [...DMX_FIXTURES.control, ...DMX_FIXTURES.visuals].forEach((fn, i) => { saved[fn] = Math.min(512, go + i); });
    }
  }
  // Saved before the Control fixture had Blackout (4th channel): Blackout goes right
  // after Brightness, and the fixtures that followed right after Control move up one
  // channel so nothing overlaps (repatch them on the desk too)
  if (saved.go && !('blackout' in saved) && DMX_FIXTURES.control.slice(0, 3).every((fn, i) => saved[fn] === saved.go + i)) {
    saved = { ...saved, blackout: saved.go + 3 };
    let at = saved.go + 3;
    for (const fns of [DMX_FIXTURES.visuals, DMX_FIXTURES.grid]) {
      if (saved[fns[0]] !== at || !fns.every((fn, i) => saved[fn] === at + i)) break;
      fns.forEach((fn) => { saved[fn] = Math.min(512, saved[fn] + 1); });
      at += fns.length;
    }
  }
  const channels = {};
  // A fixture with nothing saved follows right after the one before it (the first
  // from DMX_ADDRESS); single unsaved channels take their place in that layout
  let next = a;
  for (const [name, fns] of Object.entries(DMX_FIXTURES)) {
    const placed = fns.some((fn) => saved[fn] !== undefined);
    // The Strobe fixture came last and the channels after the Grid are patched to
    // other fixtures, so it starts at its own default (DMX_STROBE_ADDRESS)
    if (name === 'strobe') {
      const i = fns.findIndex((fn) => saved[fn]);
      next = i >= 0 ? Math.max(1, saved[fns[i]] - i) : config.dmxStrobeAddress;
    }
    const start = placed ? next : Math.min(next, 513 - fns.length);
    fns.forEach((fn, i) => { channels[fn] = saved[fn] ?? (start ? Math.min(512, start + i) : 0); });
    next = (channels[fns[fns.length - 1]] || start + fns.length - 1) + 1;
  }
  // Each fixture's start address while its channels sit there in order, else null
  const fixtures = Object.fromEntries(Object.entries(DMX_FIXTURES).map(([name, fns]) => {
    const first = channels[fns[0]];
    const start = first && fns.every((fn, i) => channels[fn] === first + i) ? first : null;
    return [name, { start, size: fns.length }];
  }));
  // Receiving can be switched off in the header's DMX menu (on unless saved off)
  const enabled = state.getState().dmxConfig?.enabled !== false;
  const universe = state.getState().dmxConfig?.universe ?? config.dmxUniverse ?? 0;
  return { universe, enabled, channels, fixtures, visuals: lab.slots() };
}

// Every universe and sender seen lately, so the DMX menu can show where the desk
// actually sends when nothing arrives on the chosen universe
const dmxHeard = new Map(); // `${universe} ${from}` -> { universe, from, at }
function noteDmxSender(universe, from) {
  const key = `${universe} ${from}`;
  const known = dmxHeard.has(key);
  dmxHeard.set(key, { universe, from, at: Date.now() });
  if (!known) setDmx({ heard: heardList() });
}
function heardList() {
  return [...dmxHeard.values()]
    .sort((a, b) => a.universe - b.universe || a.from.localeCompare(b.from))
    .map(({ universe, from }) => ({ universe, from }));
}

function setDmx(patch) {
  dmx = { ...dmx, ...patch };
  if (dmxUiTimer) return;
  dmxUiTimer = setTimeout(() => {
    dmxUiTimer = null;
    broadcastState();
  }, DMX_UI_MS);
}

function handleDmxFrame(universe, data, from) {
  if (from) noteDmxSender(universe, from);
  const { universe: want, enabled, channels } = getDmxConfig();
  if (!enabled || universe !== want) return;
  dmxLastPacket = Date.now();
  const values = {};
  for (const fn of DMX_FUNCTIONS) values[fn] = channels[fn] ? data[channels[fn] - 1] ?? 0 : null;
  handleDmxValues(values);
}

// values: { brightness, go, back, visual, ... } 0-255, or null for unused
function handleDmxValues(values) {
  const prev = dmxLast;
  dmxLast = values;
  if (!dmx.receiving || DMX_FUNCTIONS.some((fn) => values[fn] !== dmx.values?.[fn])) {
    setDmx({ receiving: true, values });
  }
  // The first frame (after start or a config change) only records where the faders are
  if (!prev) return;
  if (values.brightness !== null && values.brightness !== prev.brightness && config.novaHost) {
    setLedBrightness(Math.round((values.brightness * 100) / 255))
      .catch((err) => console.warn('DMX brightness:', err.message));
  }
  if (values.go >= DMX_ON && !(prev.go >= DMX_ON)) goNext();
  if (values.back >= DMX_ON && !(prev.back >= DMX_ON)) goBack();
  // Blackout follows its fader: past half fades to black, back below fades in.
  // Only crossings count, so the header's button still works while the fader rests.
  if (values.blackout !== null && prev.blackout !== null) {
    const on = values.blackout >= DMX_ON;
    if (on !== prev.blackout >= DMX_ON) fadeToBlack(on);
  }
  lab.applyDmx(values, prev);
  grid.applyDmx(values);
  strobe.applyDmx(values);
}

// Art-Net or the virtual desk going quiet puts the fixture back to neutral
setInterval(() => {
  if (dmx.receiving && Date.now() - dmxLastPacket > DMX_TIMEOUT_MS) {
    setDmx({ receiving: false, values: null });
    dmxLast = null;
    lab.resetDmx();
    grid.resetDmx();
    strobe.resetDmx();
  }
  let gone = false;
  for (const [key, h] of dmxHeard) {
    if (Date.now() - h.at > DMX_TIMEOUT_MS) { dmxHeard.delete(key); gone = true; }
  }
  if (gone) setDmx({ heard: heardList() });
}, 1000);

if (dmx.configured) {
  listenArtNet({
    onFrame: handleDmxFrame,
    onError: (err) => console.warn('Art-Net:', err.message),
  });
  const { universe, channels } = getDmxConfig();
  console.log(`DMX: Art-Net universe ${universe}, channels`, JSON.stringify(channels));
}

// Virtual desk in the Visuals lab: the fixture's values without Art-Net, handled
// like a frame from the desk. The lab repeats them every second, so they time out
// like a desk that goes away.
app.post('/api/dmx/desk', (req, res) => {
  const values = {};
  for (const fn of DMX_FUNCTIONS) {
    const v = req.body?.values?.[fn];
    values[fn] = Number.isInteger(v) && v >= 0 && v <= 255 ? v : null;
  }
  dmxLastPacket = Date.now();
  handleDmxValues(values);
  res.json({ ok: true });
});

// GDTF fixture types for desks that load GDTF (gdtf.js); the dot2 uses the XML files
const GDTF_FIXTURES = {
  control: () => gdtf.controlFixture(),
  visuals: () => gdtf.visualsFixture(lab.slots()),
  grid: () => gdtf.gridFixture({ shapes: gridShapes, cols: gridCols, count: gridCells }),
  strobe: () => gdtf.strobeFixture(),
};
app.get('/api/dmx/gdtf/:fixture.gdtf', (req, res) => {
  const make = GDTF_FIXTURES[req.params.fixture];
  if (!make) return res.status(404).json({ error: `fixture must be ${Object.keys(GDTF_FIXTURES).join(', ')}` });
  res.attachment(`backdrop@${req.params.fixture[0].toUpperCase()}${req.params.fixture.slice(1)}.gdtf`);
  res.type('application/zip');
  res.send(gdtf.gdtf(make()));
});

// Channels 1-512, or 0 for unused
app.put('/api/dmx', (req, res) => {
  if (!dmx.configured) return res.status(501).json({ error: 'DMX is disabled (DMX_UNIVERSE is empty)' });
  const cur = getDmxConfig();
  const channels = { ...cur.channels };
  const { enabled, universe } = req.body ?? {};
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled must be true or false' });
  }
  // Art-Net port address: 0-32767 (Net, Sub-Net and Universe in one number)
  if (universe !== undefined && !(Number.isInteger(universe) && universe >= 0 && universe <= 32767)) {
    return res.status(400).json({ error: 'Universe must be 0-32767' });
  }
  // All fixtures one after another from a start address (default 1), in the
  // order Control, Visuals, Grid, Strobe: one universe just for backdrop
  if (req.body?.layout !== undefined && req.body.layout !== 'pack') {
    return res.status(400).json({ error: 'layout must be pack' });
  }
  if (req.body?.layout === 'pack') {
    const start = req.body.start ?? 1;
    const total = DMX_FUNCTIONS.length;
    if (!Number.isInteger(start) || start < 1 || start > 513 - total) {
      return res.status(400).json({ error: `Start must be 1-${513 - total} (backdrop uses ${total} channels)` });
    }
    DMX_FUNCTIONS.forEach((fn, i) => { channels[fn] = start + i; });
  }
  // A start address patches a whole fixture there, like on the desk
  if (req.body?.layout === undefined && req.body?.start !== undefined) {
    const fns = DMX_FIXTURES[req.body.fixture];
    if (!fns) return res.status(400).json({ error: `fixture must be ${Object.keys(DMX_FIXTURES).join(', ')}` });
    const start = req.body.start;
    const last = 513 - fns.length;
    if (!Number.isInteger(start) || start < 1 || start > last) {
      return res.status(400).json({ error: `Start address must be 1-${last} (the fixture has ${fns.length} channels)` });
    }
    fns.forEach((fn, i) => { channels[fn] = start + i; });
  }
  for (const fn of DMX_FUNCTIONS) {
    const ch = req.body?.channels?.[fn];
    if (ch === undefined) continue;
    if (!Number.isInteger(ch) || ch < 0 || ch > 512) {
      return res.status(400).json({ error: `${fn} channel must be 1-512, or 0 for unused` });
    }
    channels[fn] = ch;
  }
  state.updateState({ dmxConfig: { channels, enabled: enabled ?? cur.enabled, universe: universe ?? cur.universe } });
  dmxLast = null;
  lab.resetDmx();
  grid.resetDmx();
  strobe.resetDmx();
  dmx = { ...dmx, receiving: false, values: null };
  broadcastState();
  res.json(getDmxConfig());
});

const server = app.listen(config.port, () => {
  console.log(`backdrop listening on port ${config.port}`);
});

// Upload-only listener for the QR code (LAN, or a Cloudflare Tunnel); it serves nothing but the upload page
if (remoteUpload) {
  remoteUpload.publicApp.listen(config.remoteUploadPort, config.remoteUploadHost, () => {
    console.log(`phone uploads listening on ${config.remoteUploadHost}:${config.remoteUploadPort}`);
  }).on('error', (err) => console.warn('Phone upload server failed:', err.message));
}

wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({
    ...state.getState(),
    diskFree: getDiskFree(),
    isTransitioning,
    mpvConnected: mpv.connected,
    led,
    hdmi,
    dmx: { ...dmx, ...getDmxConfig() },
    visual: lab.status(),
    grid: grid.status(),
    blackout: blackTarget === 1,
  }));
  pollLed();
  pollHdmi();
});

mpv.on('connected', () => broadcastState());
mpv.on('disconnected', () => broadcastState());

function ensureSocketDir() {
  const dir = path.dirname(config.mpvSocket);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function spawnMpvProcess() {
  ensureSocketDir();
  if (fs.existsSync(config.mpvSocket)) {
    try { fs.unlinkSync(config.mpvSocket); } catch (_) {}
  }
  const mpvBin = process.platform === 'linux' && fs.existsSync('/usr/bin/mpv') ? '/usr/bin/mpv' : 'mpv';
  const hasDisplay = !!process.env.DISPLAY;
  const args = [
    '--idle',
    `--force-window=${hasDisplay ? 'yes' : 'no'}`,
    `--input-ipc-server=${config.mpvSocket}`,
    '--no-osc',
    '--no-osd-bar',
    '--no-input-default-bindings',
    '--image-display-duration=inf',
  ];
  if (config.isDev || process.platform === 'darwin') {
    if (hasDisplay) {
      args.push('--geometry=1280x720');
    } else {
      args.push('--vo=null', '--no-terminal', '--really-quiet');
    }
  } else {
    args.push('--vo=drm', '--hwdec=vaapi', '--fs', '--no-terminal', '--really-quiet');
  }
  console.log('Spawning mpv, socket:', config.mpvSocket);
  mpvProcess = spawn(mpvBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  mpvProcess.stderr?.on('data', (d) => process.stderr.write(d));
  mpvProcess.on('error', (err) => {
    console.warn('Failed to spawn mpv:', err.message);
    if (err.code === 'ENOENT') console.warn('Install mpv: apt install mpv');
  });
  mpvProcess.on('exit', (code, signal) => {
    mpvProcess = null;
    if (code != null && code !== 0) console.warn('mpv exited:', code);
  });
  return mpvProcess;
}

function waitForSocket(maxMs = 5000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (fs.existsSync(config.mpvSocket)) return resolve(true);
      if (Date.now() - start > maxMs) return resolve(false);
      setTimeout(check, 100);
    };
    check();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function connectMpv() {
  if (config.spawnMpv) {
    spawnMpvProcess();
    if (await waitForSocket(10000)) {
      await sleep(500);
    } else {
      console.warn('mpv socket did not appear in time at', config.mpvSocket);
    }
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await mpv.connect();
      return;
    } catch (err) {
      if (attempt < 3) {
        await sleep(1000);
      } else {
        console.warn('mpv not available:', err.message, '(socket:', config.mpvSocket + ')');
        broadcastState();
      }
    }
  }
}

connectMpv();

function shutdown() {
  state.flush();
  mpv.disconnect();
  if (mpvProcess) {
    mpvProcess.kill('SIGTERM');
    mpvProcess = null;
  }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
