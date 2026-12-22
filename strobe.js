/**
 * Strobe over the wall, from the desk (setup/DMX.md, the last four channels of the
 * backdrop fixture in Full mode). Four plain
 * channels, one function each, so the desk can patch them as generic dimmers:
 *   flash        white strobe intensity (0 = off)
 *   flash_rate   white strobe speed, 1-12 flashes a second
 *   black        black strobe intensity (0 = off): the wall goes black and the
 *                picture only flashes through for a few frames each beat
 *   black_rate   black strobe speed, 1-12 cuts a second
 * Both are an OSD layer in mpv, so they play over whatever the wall shows (cues,
 * visuals, grid), in an even rhythm. Nothing flashes while the wall is blacked
 * out. When both are up, the white strobe wins.
 */
const DMX_FUNCTIONS = ['flash', 'flash_rate', 'black', 'black_rate'];

// Flashes last 3-4 frames of the 60 Hz wall, so mpv never drops one
const FRAME_MS = 1000 / 60;
const MAX_HZ = 12;

function createStrobe({ mpv, isBlack }) {
  let values = { flash: 0, flash_rate: 0, black: 0, black_rate: 0 };
  let timer = null;
  let offTimer = null;
  let lit = false;
  let due = 0; // when the next flash is due, so the rhythm doesn't drift

  function show(level, colour) {
    lit = level > 0;
    mpv.setFlash(level, colour).catch(() => {});
  }

  function stop() {
    clearTimeout(timer);
    clearTimeout(offTimer);
    timer = null;
    offTimer = null;
    if (lit) show(0);
  }

  function tick() {
    timer = null;
    const white = values.flash > 0;
    if (!white && !(values.black > 0)) return stop();
    const rate = white ? values.flash_rate : values.black_rate;
    // Whole 60 Hz frames, so every flash lands on the same number of frames
    const next = Math.round(1000 / (1 + (rate / 255) * (MAX_HZ - 1)) / FRAME_MS) * FRAME_MS;
    // White: a short flash each beat. Black: the wall stays black and the picture
    // only shows for 3 frames each beat, the same snap as the white one, inverted
    const on = white
      ? Math.round(Math.min(next / 2, 4 * FRAME_MS) / FRAME_MS) * FRAME_MS
      : Math.max(next - 3 * FRAME_MS, Math.round(next / 2 / FRAME_MS) * FRAME_MS);
    if (!isBlack()) {
      show(white ? values.flash / 255 : values.black / 255, white ? 'FFFFFF' : '000000');
      clearTimeout(offTimer);
      offTimer = setTimeout(() => { offTimer = null; if (lit) show(0); }, on);
    }
    const now = Date.now();
    due = due && due + next > now ? due + next : now + next;
    timer = setTimeout(tick, due - now);
  }

  return {
    DMX_FUNCTIONS,
    applyDmx(v) {
      values = Object.fromEntries(DMX_FUNCTIONS.map((fn) => [fn, v[fn] ?? 0]));
      if (values.flash > 0 || values.black > 0) {
        if (!timer) { due = 0; tick(); }
      } else {
        stop();
      }
    },
    resetDmx() {
      values = { flash: 0, flash_rate: 0, black: 0, black_rate: 0 };
      stop();
    },
  };
}

module.exports = { createStrobe, DMX_FUNCTIONS };
