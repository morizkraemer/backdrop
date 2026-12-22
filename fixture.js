/**
 * backdrop on the desk (setup/DMX.md): one fixture, patched from one start
 * address, in one of two modes:
 *   full   36 channels: Control, the Wall channel (Cues / Visuals / Grid), one
 *          RGB shared by Visuals and Grid, the Visuals channels, the Grid's
 *          shape and 16 cells, and the strobe over the wall
 *   basic  4 channels: GO, BACK, Brightness, Blackout, for a desk that only
 *          wants to run the cue list. The channels after it are other fixtures'.
 * Basic is the first 4 channels of Full, so both play the same way.
 *
 * FUNCTIONS lists each function in channel order; the server reads them from
 * the start address (server.js getDmxConfig). The dot2 gets one MA fixture
 * type per mode here; desks that load GDTF get gdtf.js's file with both modes.
 */
const visualsLab = require('./visuals-lab');
const grid = require('./grid');
const strobe = require('./strobe');

const { maFixtureType, dmxChannel, dmxSet, DMX_SLOT } = visualsLab;

const CONTROL = ['go', 'back', 'brightness', 'blackout'];
// The visuals' own channels after the shared RGB: select, colour, speed, strobe, Control 1-3
const VISUALS = visualsLab.DMX_FUNCTIONS.filter((fn) => !['red', 'green', 'blue'].includes(fn));
const FUNCTIONS = [
  ...CONTROL,
  'wall',
  'red', 'green', 'blue',
  ...VISUALS,
  ...grid.DMX_FUNCTIONS,
  ...strobe.DMX_FUNCTIONS,
];
const MODES = {
  full: FUNCTIONS,
  basic: CONTROL,
};
const MODE_NAMES = { full: 'Full', basic: 'Basic' };

// The Wall channel: 0-63 leaves the wall to backdrop's tabs, the rest picks one.
// Only a change of range acts, so the tabs still work while the fader rests.
const WALL = [null, 'cues', 'visuals', 'grid'];
const WALL_NAMES = ['backdrop', 'Cues', 'Visuals', 'Grid'];
const wallOf = (v) => (v === null || v === undefined ? null : WALL[Math.min(3, Math.floor(v / 64))]);

const ONOFF = (off, on) => [dmxSet(off, 0, 127), dmxSet(on, 128, 255)];
const level = (name) => [dmxSet(name, 0, 255)];

// The dot2 fixture type for one mode. dot2 only knows its own attributes, so
// each function sits on the nearest free one (table in setup/DMX.md); GO, BACK,
// Blackout, Wall and the strobe stay off Dimmer, so Full never fires them.
function dot2Fixture(mode, slots) {
  const control = [
    dmxChannel(1, 'PRISMA1', 'BEAM', 'BEAM', ONOFF('Rest', 'GO')),
    dmxChannel(2, 'PRISMA2', 'BEAM', 'BEAM', ONOFF('Rest', 'BACK')),
    dmxChannel(3, 'DIM', 'DIMMER', 'DIMMER', [dmxSet('Closed', 0, 0), dmxSet('Open', 255, 255)]),
    dmxChannel(4, 'PRISMA3', 'BEAM', 'BEAM', ONOFF('Off', 'Blackout')),
  ];
  if (mode === 'basic') return maFixtureType('backdrop', control, null, 'Basic 4ch');
  const visualSets = [
    dmxSet('Keep', 0, DMX_SLOT - 1),
    ...slots.map((s) => dmxSet(s.name, s.value, s.value + DMX_SLOT - 1)),
  ];
  return maFixtureType('backdrop', [
    ...control,
    dmxChannel(5, 'FOCUS', 'FOCUS', 'FOCUS', WALL_NAMES.map((name, i) => dmxSet(name, i * 64, i * 64 + 63))),
    dmxChannel(6, 'COLORRGB1', 'RGB', 'COLOR'),
    dmxChannel(7, 'COLORRGB2', 'RGB', 'COLOR'),
    dmxChannel(8, 'COLORRGB3', 'RGB', 'COLOR'),
    dmxChannel(9, 'GOBO1', 'GOBO', 'GOBO', visualSets),
    dmxChannel(10, 'COLOR1', 'COLOR', 'COLOR', level('Second colour')),
    dmxChannel(11, 'GOBO1_POS', 'GOBO', 'GOBO', [dmxSet('Speed slow', 0, 0), dmxSet('Speed fast', 255, 255)]),
    dmxChannel(12, 'SHUTTER', 'SHUTTER', 'BEAM', [dmxSet('Open', 0, 9), dmxSet('Strobe 1-20 Hz', 10, 255)], [0, 20]),
    dmxChannel(13, 'GOBO2', 'GOBO', 'GOBO', level('Control 1')),
    dmxChannel(14, 'GOBO2_POS', 'GOBO', 'GOBO', level('Control 2')),
    dmxChannel(15, 'GOBO3', 'GOBO', 'GOBO', level('Control 3')),
    dmxChannel(16, 'GOBO3_POS', 'GOBO', 'GOBO', grid.SHAPES.map((name, i) => dmxSet(name, i * 64, i * 64 + 63))),
    dmxChannel(33, 'IRIS', 'BEAM', 'BEAM', [dmxSet('White strobe off', 0, 0), dmxSet('White strobe', 1, 255)]),
    dmxChannel(34, 'ZOOM', 'FOCUS', 'FOCUS', [dmxSet('White 1-12 Hz', 0, 255)], [1, 12]),
    dmxChannel(35, 'FROST', 'BEAM', 'BEAM', [dmxSet('Black strobe off', 0, 0), dmxSet('Black strobe', 1, 255)]),
    dmxChannel(36, 'COLOR2', 'COLOR', 'COLOR', [dmxSet('Black 1-12 Hz', 0, 255)], [1, 12]),
  ], {
    name: 'Cell',
    count: grid.CELLS,
    at: 17,
    channel: dmxChannel(1, 'DIM', 'DIMMER', 'DIMMER', [dmxSet('Closed', 0, 0), dmxSet('Open', 255, 255)]),
  }, 'Full 36ch');
}

module.exports = { FUNCTIONS, MODES, MODE_NAMES, CONTROL, VISUALS, WALL, WALL_NAMES, wallOf, dot2Fixture };
