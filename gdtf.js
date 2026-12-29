/**
 * The GDTF fixture type of the backdrop fixture (fixture.js, setup/DMX.md), with
 * both its modes (Full, Basic), for desks that load GDTF (grandMA3 and others).
 * The dot2 can't: it gets its own XML files (fixture.js dot2Fixture).
 *
 * A .gdtf file is a zip with description.xml (GDTF 1.2). Each function sits on
 * the nearest standard GDTF attribute, so a desk files it in a familiar feature
 * group, and channel functions and sets carry backdrop's names.
 */
const zlib = require('zlib');

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// The attributes the fixture uses. Each function has its own attribute, named for
// what it does, so a desk's encoders read GO, Wall, Visual, Speed... and the
// feature groups put them on sensible pages: Control (GO, BACK, Blackout, Wall),
// Dimmer, Color (RGB, second colour), Video (the visuals and the Grid's shape)
// and Beam (the strobes). Only Dimmer and RGB are GDTF's standard ones, so Full,
// the grand master and colour pickers work as on any fixture. A desk sorts
// attributes by name on a page (MA3 put BACK before GO), so each name starts
// with Bd and its number in channel order; the pretty names are what it shows.
const ATTRIBUTES = {
  Bd01GO: { pretty: 'GO', feature: 'Control.Control' },
  Bd02BACK: { pretty: 'BACK', feature: 'Control.Control' },
  Bd03Blackout: { pretty: 'Blackout', feature: 'Control.Control' },
  Bd04Wall: { pretty: 'Wall', feature: 'Control.Control' },
  Dimmer: { pretty: 'Dim', feature: 'Dimmer.Dimmer', unit: 'LuminousIntensity' },
  ColorAdd_R: { pretty: 'R', feature: 'Color.RGB', group: 'ColorRGB', unit: 'ColorComponent', color: '0.64,0.33,21.3' },
  ColorAdd_G: { pretty: 'G', feature: 'Color.RGB', group: 'ColorRGB', unit: 'ColorComponent', color: '0.3,0.6,71.5' },
  ColorAdd_B: { pretty: 'B', feature: 'Color.RGB', group: 'ColorRGB', unit: 'ColorComponent', color: '0.15,0.06,7.2' },
  Bd05Colour2: { pretty: 'Colour 2', feature: 'Color.Color' },
  Bd06Visual: { pretty: 'Visual', feature: 'Video.Video' },
  Bd07VisualSpeed: { pretty: 'Speed', feature: 'Video.Video', unit: 'Frequency' },
  Bd08VisualControl1: { pretty: 'Control 1', feature: 'Video.Video' },
  Bd09VisualControl2: { pretty: 'Control 2', feature: 'Video.Video' },
  Bd10VisualControl3: { pretty: 'Control 3', feature: 'Video.Video' },
  Bd11GridShape: { pretty: 'Shape', feature: 'Video.Video' },
  Bd12VisualStrobe: { pretty: 'Visual strobe', feature: 'Beam.Beam', unit: 'Frequency' },
  Bd13WhiteStrobe: { pretty: 'White strobe', feature: 'Beam.Beam' },
  Bd14WhiteRate: { pretty: 'White rate', feature: 'Beam.Beam', main: 'Bd13WhiteStrobe', unit: 'Frequency' },
  Bd15BlackStrobe: { pretty: 'Black strobe', feature: 'Beam.Beam' },
  Bd16BlackRate: { pretty: 'Black rate', feature: 'Beam.Beam', main: 'Bd15BlackStrobe', unit: 'Frequency' },
};

// A fixed id, so a desk sees a downloaded file again as the same fixture type
// (the four separate fixtures before it used ...6071-6074, the first one fixture
// with generic attribute names ...6075, readable names before they were numbered ...6076)
const FIXTURE_ID = '6F3B2C1A-4D5E-4F60-9A1B-2C3D4E5F6077';

const IDENTITY = '{1,0,0,0}{0,1,0,0}{0,0,1,0}{0,0,0,1}';
const at3 = (x, y, z = 0) => `{1,0,0,${x}}{0,1,0,${y}}{0,0,1,${z}}{0,0,0,1}`;

/**
 * One channel function (a DMX range with one attribute):
 *   { name, attribute, from, phys: [from, to], sets: [{ name, from }], mode }
 * A set runs to the next set's start; sets name what a value does. mode
 * ({ master, from, to }) makes the function the active one only while the
 * master DMX channel is in that range (GDTF ModeMaster): Control 1-3 get one
 * function per visual, named for what they move, and the desk switches with
 * Visual select.
 */
const fn = (name, attribute, from = 0, opts = {}) => ({ name, attribute, from, ...opts });
const set = (name, from) => ({ name, from });

/**
 * One DMX channel: { offset, geometry, functions }. The logical channel's
 * attribute is the first function's.
 */
function channelXml(ch) {
  const attribute = ch.functions[0].attribute;
  const fns = ch.functions.map((f) => {
    const [pFrom, pTo] = f.phys ?? [0, 1];
    const sets = (f.sets ?? []).map((s) => `
              <ChannelSet Name="${esc(s.name)}" DMXFrom="${s.from}/1"/>`).join('');
    const mode = f.mode ? ` ModeMaster="${f.mode.master}" ModeFrom="${f.mode.from}/1" ModeTo="${f.mode.to}/1"` : '';
    return `
            <ChannelFunction Name="${esc(f.name)}" Attribute="${f.attribute}" OriginalAttribute="" DMXFrom="${f.from}/1" Default="${f.default ?? f.from}/1" PhysicalFrom="${pFrom}" PhysicalTo="${pTo}" RealFade="0" RealAcceleration="0"${mode}>${sets}
            </ChannelFunction>`;
  }).join('');
  return `
        <DMXChannel DMXBreak="1" Offset="${ch.offset}" Highlight="None" Geometry="${ch.geometry}">
          <LogicalChannel Attribute="${attribute}" Snap="No" Master="None" MibFade="0" DMXChangeTimeLimit="0">${fns}
          </LogicalChannel>
        </DMXChannel>`;
}

function attributeDefinitions(used) {
  const groups = {};
  for (const a of used) {
    const [group, feature] = ATTRIBUTES[a].feature.split('.');
    (groups[group] ??= new Set()).add(feature);
  }
  const activation = [...new Set(used.map((a) => ATTRIBUTES[a].group).filter(Boolean))];
  return `
    <AttributeDefinitions>
      <ActivationGroups>${activation.map((g) => `
        <ActivationGroup Name="${g}"/>`).join('')}
      </ActivationGroups>
      <FeatureGroups>${Object.entries(groups).map(([g, fs]) => `
        <FeatureGroup Name="${g}" Pretty="${g}">${[...fs].map((f) => `
          <Feature Name="${f}"/>`).join('')}
        </FeatureGroup>`).join('')}
      </FeatureGroups>
      <Attributes>${used.map((a) => {
    const d = ATTRIBUTES[a];
    return `
        <Attribute Name="${a}" Pretty="${esc(d.pretty)}"${d.group ? ` ActivationGroup="${d.group}"` : ''} Feature="${d.feature}"${d.main ? ` MainAttribute="${d.main}"` : ''} PhysicalUnit="${d.unit ?? 'None'}"${d.color ? ` Color="${d.color}"` : ''}/>`;
  }).join('')}
      </Attributes>
    </AttributeDefinitions>`;
}

/**
 * description.xml for one fixture type with several DMX modes. Each mode:
 * { name, channels: [{ offset, functions }] on the body, cells }. cells (the
 * Grid): { count, at, functions } puts count cell geometries of one channel
 * each from DMX offset at, which a desk shows as subfixtures; geometry.cells
 * ({ count, cols }) lays them out like on the wall.
 */
function description({ name, about, modes, cells = null }) {
  const modeChannels = modes.map((m) => [
    ...m.channels.map((c) => ({ ...c, geometry: 'Body' })),
    ...(m.cells ? [{ offset: 1, geometry: 'Cell', functions: m.cells.functions }] : []),
  ]);
  const used = [...new Set(modeChannels.flat().flatMap((c) => c.functions.map((f) => f.attribute)))]
    .sort((a, b) => Object.keys(ATTRIBUTES).indexOf(a) - Object.keys(ATTRIBUTES).indexOf(b));
  // Cells sit in rows like on the wall, 0.25 m apart, row 1 on top. Their DMX
  // offset is the one of the mode with cells (only Full has them).
  const at = modes.find((m) => m.cells)?.cells.at;
  const refs = cells ? Array.from({ length: cells.count }, (_, i) => {
    const x = ((i % cells.cols) - (cells.cols - 1) / 2) * 0.25;
    const z = -Math.floor(i / cells.cols) * 0.25;
    return `
        <GeometryReference Name="Cell ${i + 1}" Geometry="Cell" Position="${at3(x, 0, z)}">
          <Break DMXOffset="${at + i}" DMXBreak="1"/>
        </GeometryReference>`;
  }).join('') : '';
  const width = cells ? cells.cols * 0.25 : 0.4;
  const dmxModes = modes.map((m, i) => `
      <DMXMode Name="${esc(m.name)}" Geometry="Body">
        <DMXChannels>${modeChannels[i].map(channelXml).join('')}
        </DMXChannels>
        <Relations/>
        <FTMacros/>
      </DMXMode>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<GDTF DataVersion="1.2">
  <FixtureType Name="${esc(name)}" ShortName="${esc(name)}" LongName="${esc(name)}" Manufacturer="backdrop" Description="${esc(about)}" FixtureTypeID="${FIXTURE_ID}" Thumbnail="" RefFT="" CanHaveChildren="Yes">${attributeDefinitions(used)}
    <Wheels/>
    <PhysicalDescriptions/>
    <Models>
      <Model Name="Body" Length="${width}" Width="0.1" Height="0.2" PrimitiveType="Cube"/>${cells ? `
      <Model Name="Cell" Length="0.2" Width="0.05" Height="0.2" PrimitiveType="Cube"/>` : ''}
    </Models>
    <Geometries>
      <Geometry Name="Body" Model="Body" Position="${IDENTITY}">${refs}
      </Geometry>${cells ? `
      <Geometry Name="Cell" Model="Cell" Position="${IDENTITY}"/>` : ''}
    </Geometries>
    <DMXModes>${dmxModes}
    </DMXModes>
    <Revisions>
      <Revision Text="Made by backdrop" Date="2026-12-22T12:00:00" UserID="0" ModifiedBy="backdrop"/>
    </Revisions>
    <FTPresets/>
    <Protocols/>
  </FixtureType>
</GDTF>
`;
}

// --- The fixture (same channel order as fixture.js FUNCTIONS) ---

const rgb = (offset) => ['Red', 'Green', 'Blue'].map((c, i) => ({
  offset: offset + i, functions: [fn(c, `ColorAdd_${c[0]}`)],
}));

// One function per visual on a channel that changes meaning with Visual select:
// Keep (0-4) and values past the last visual keep the plain name; each visual's
// range gets the name of what it moves there (names(slot), null = nothing), as
// the function and as a set, so the encoder's value reads it too. Function names
// must be unique on a channel, so each carries its visual.
const SELECT = 'Body_Bd06Visual'; // the DMX channel of Visual select: geometry_attribute
function perVisual(plain, attribute, slots, names, opts = {}) {
  const span = slots[0] ? slots[0].value : 5;
  const end = slots.length ? slots[slots.length - 1].value + span - 1 : 255;
  const named = (name, mode) => fn(name, attribute, 0, { ...opts, mode, sets: [set(name.split(' · ')[0], 0)] });
  return [
    named(plain, { master: SELECT, from: 0, to: span - 1 }),
    ...slots.map((s) => named(`${names(s) ?? '(unused)'} · ${s.name}`, { master: SELECT, from: s.value, to: s.value + span - 1 })),
    ...(end < 255 ? [named(`${plain} · other`, { master: SELECT, from: end + 1, to: 255 })] : []),
  ];
}

/**
 * slots: [{ value, name, controls: [3 names or null], colour2 }] from the Visuals
 * lab (deskSlots), value = first DMX value of each visual; shapes: the Grid's
 * shape names, 64 values each; wall: the Wall channel's range names, 64 values
 * each; cols, count: the Grid's cells
 */
function backdropFixture({ slots, shapes, wall, cols, count }) {
  const onOff = (off, on) => [set(off, 0), set(on, 128)];
  const control = [
    { offset: 1, functions: [fn('GO', 'Bd01GO', 0, { sets: onOff('Rest', 'GO') })] },
    { offset: 2, functions: [fn('BACK', 'Bd02BACK', 0, { sets: onOff('Rest', 'BACK') })] },
    { offset: 3, functions: [fn('Brightness', 'Dimmer', 0, { sets: [set('Closed', 0), set('Open', 255)] })] },
    { offset: 4, functions: [fn('Blackout', 'Bd03Blackout', 0, { sets: onOff('Off', 'Blackout') })] },
  ];
  const cellsAt = 17;
  const full = [
    ...control,
    { offset: 5, functions: [fn('Wall', 'Bd04Wall', 0, { sets: wall.map((w, i) => set(w, i * 64)) })] },
    ...rgb(6),
    { offset: 9, functions: [fn('Visual', 'Bd06Visual', 0, { sets: [set('Keep', 0), ...slots.map((s) => set(s.name, s.value))] })] },
    { offset: 10, functions: perVisual('Colour 2', 'Bd05Colour2', slots, (s) => s.colour2) },
    { offset: 11, functions: [fn('Speed', 'Bd07VisualSpeed', 0, { sets: [set('Slow', 0), set('Fast', 255)] })] },
    { offset: 12, functions: [fn('Visual strobe', 'Bd12VisualStrobe', 0, { phys: [0, 20], sets: [set('Open', 0), set('Strobe 1-20 Hz', 10)] })] },
    ...[0, 1, 2].map((i) => ({
      offset: 13 + i,
      functions: perVisual(`Control ${i + 1}`, `Bd${String(8 + i).padStart(2, '0')}VisualControl${i + 1}`, slots, (s) => s.controls?.[i] ?? null),
    })),
    { offset: 16, functions: [fn('Shape', 'Bd11GridShape', 0, { sets: shapes.map((s, i) => set(s, i * 64)) })] },
    { offset: cellsAt + count, functions: [fn('White strobe', 'Bd13WhiteStrobe', 0, { sets: [set('Off', 0), set('On', 1)] })] },
    { offset: cellsAt + count + 1, functions: [fn('White rate', 'Bd14WhiteRate', 0, { phys: [1, 12] })] },
    { offset: cellsAt + count + 2, functions: [fn('Black strobe', 'Bd15BlackStrobe', 0, { sets: [set('Off', 0), set('On', 1)] })] },
    { offset: cellsAt + count + 3, functions: [fn('Black rate', 'Bd16BlackRate', 0, { phys: [1, 12] })] },
  ];
  const size = full.length + count;
  return description({
    name: 'backdrop',
    about: `backdrop LED wall: Full (${size} ch) plays cues, visuals, the ${cols}x${count / cols} Grid and the strobe; Basic (4 ch) only GO, BACK, brightness, blackout`,
    modes: [
      { name: `Full ${size}ch`, channels: full, cells: { at: cellsAt, functions: [fn('Dimmer', 'Dimmer', 0, { sets: [set('Closed', 0), set('Open', 255)] })] } },
      { name: 'Basic 4ch', channels: control },
    ],
    cells: { count, cols },
  });
}

// --- Zip (one deflated file) ---

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(name, content) {
  const data = Buffer.from(content, 'utf8');
  const packed = zlib.deflateRawSync(data);
  const fname = Buffer.from(name, 'utf8');
  const crc = crc32(data);
  const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 21; // fixed, so downloads are identical
  const head = (sig, extra) => {
    const b = Buffer.alloc(extra);
    b.writeUInt32LE(sig, 0);
    return b;
  };
  const local = head(0x04034b50, 30);
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(0, 6); // flags
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt16LE(0, 10); // time
  local.writeUInt16LE(DOS_DATE, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(fname.length, 26);
  local.writeUInt16LE(0, 28);
  const central = head(0x02014b50, 46);
  central.writeUInt16LE(20, 4); // made by
  central.writeUInt16LE(20, 6); // needed
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(DOS_DATE, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(fname.length, 28);
  // extra, comment, disk, internal attrs = 0; external attrs = 0; offset of local header = 0
  const centralStart = local.length + fname.length + packed.length;
  const end = head(0x06054b50, 22);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + fname.length, 12);
  end.writeUInt32LE(centralStart, 16);
  return Buffer.concat([local, fname, packed, central, fname, end]);
}

const gdtf = (xml) => zip('description.xml', xml);

module.exports = { gdtf, backdropFixture, crc32 };
