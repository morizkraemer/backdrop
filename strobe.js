/**
 * Strobe over the wall, from the desk (setup/DMX.md, Strobe fixture). Four plain
 * channels, one function each, so the desk can patch them as generic dimmers:
 *   flash        white strobe intensity (0 = off)
 *   flash_rate   white strobe speed, 1-25 flashes a second
 *   stutter      black strobe intensity (0 = off)
 *   stutter_rate black strobe speed, 1-25 flashes a second
 * Each strobe is its own OSD layer in mpv, so it plays over whatever the wall
 * shows (cues, visuals, grid). Neither flashes while the wall is blacked out.
 */
const DMX_FUNCTIONS = ['flash', 'flash_rate', 'stutter', 'stutter_rate'];

const FRAME_MS = 1000 / 60;
const hz = (v) => 1 + (v / 255) * 24; // 1-25 Hz

// One strobe on a steady clock: each flash is due a whole period after the last
// one was due, so timer jitter does not add up. The flash stays on for half the
// period (2-4 frames), long enough that mpv never drops one.
function createLayer(mpv, colour, isBlack) {
  let level = 0;
  let period = 1000;
  let timer = null;
  let due = 0;
  let lit = false;

  function show(l) {
    lit = l > 0;
    mpv.setFlash(l, colour).catch(() => {});
  }

  function tick() {
    if (!isBlack()) {
      show(level);
      const on = Math.min(Math.max(period / 2, 2 * FRAME_MS), 4 * FRAME_MS, period - FRAME_MS);
      setTimeout(() => { if (lit) show(0); }, on);
    }
    due += period;
    // Fallen far behind (a stalled event loop): start the clock again from now
    if (due < Date.now() - period) due = Date.now() + period;
    timer = setTimeout(tick, Math.max(0, due - Date.now()));
  }

  return {
    set(intensity, rate) {
      level = intensity / 255;
      period = 1000 / hz(rate);
      if (level > 0 && !timer) {
        due = Date.now();
        tick();
      } else if (level <= 0) {
        this.stop();
      }
    },
    stop() {
      clearTimeout(timer);
      timer = null;
      if (lit) show(0);
    },
  };
}

function createStrobe({ mpv, isBlack }) {
  const white = createLayer(mpv, 'white', isBlack);
  const black = createLayer(mpv, 'black', isBlack);

  return {
    DMX_FUNCTIONS,
    applyDmx(v) {
      white.set(v.flash ?? 0, v.flash_rate ?? 0);
      black.set(v.stutter ?? 0, v.stutter_rate ?? 0);
    },
    resetDmx() {
      white.stop();
      black.stop();
    },
  };
}

module.exports = { createStrobe, DMX_FUNCTIONS };
