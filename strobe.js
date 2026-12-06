/**
 * Strobe over the wall, from the desk (setup/DMX.md, Strobe fixture). Four plain
 * channels, one function each, so the desk can patch them as generic dimmers:
 *   flash        white strobe intensity (0 = off)
 *   flash_rate   white strobe speed, 1-25 flashes a second
 *   stutter      stutter strobe intensity (0 = off): irregular flashes and bursts
 *   stutter_rate how busy the stutter is
 * The flash is a white OSD layer in mpv, so it plays over whatever the wall shows
 * (cues, visuals, grid). It never flashes while the wall is blacked out.
 */
const DMX_FUNCTIONS = ['flash', 'flash_rate', 'stutter', 'stutter_rate'];

const FLASH_MS = 30; // ~2 frames at 60 Hz
const hz = (v) => 1 + (v / 255) * 24; // 1-25 Hz

function createStrobe({ mpv, isBlack }) {
  let values = { flash: 0, flash_rate: 0, stutter: 0, stutter_rate: 0 };
  let timer = null;
  let lit = false;

  const intensity = () => Math.max(values.flash || 0, values.stutter || 0);

  function flash(level) {
    lit = level > 0;
    mpv.setFlash(level).catch(() => {});
  }

  function stop() {
    clearTimeout(timer);
    timer = null;
    if (lit) flash(0);
  }

  // One flash, then waits for the next; the white strobe wins when both are up
  function tick() {
    timer = null;
    const white = values.flash > 0;
    const stutter = values.stutter > 0;
    if (!white && !stutter) return stop();
    const level = (white ? values.flash : values.stutter) / 255;
    let next;
    if (white) {
      next = 1000 / hz(values.flash_rate || 0);
    } else {
      // Stutter: random gaps around the rate, now and then a quick burst
      const base = 1000 / (1 + ((values.stutter_rate || 0) / 255) * 11); // 1-12 Hz
      next = Math.random() < 0.3 ? 60 + Math.random() * 40 : base * (0.3 + Math.random() * 1.7);
    }
    if (!isBlack()) {
      flash(level);
      setTimeout(() => { if (lit) flash(0); }, Math.min(FLASH_MS, next / 2));
    }
    timer = setTimeout(tick, Math.max(FLASH_MS * 1.5, next));
  }

  return {
    DMX_FUNCTIONS,
    applyDmx(v) {
      values = Object.fromEntries(DMX_FUNCTIONS.map((fn) => [fn, v[fn] ?? 0]));
      if (intensity() > 0) {
        if (!timer) tick();
      } else {
        stop();
      }
    },
    resetDmx() {
      values = { flash: 0, flash_rate: 0, stutter: 0, stutter_rate: 0 };
      stop();
    },
  };
}

module.exports = { createStrobe, DMX_FUNCTIONS };
