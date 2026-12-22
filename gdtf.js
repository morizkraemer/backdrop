/**
 * GDTF fixture types for backdrop's desk fixtures (setup/DMX.md): Control,
 * Visuals, Grid and Strobe, for desks that load GDTF (grandMA3 and others). The
 * dot2 can't: it keeps its own XML files (visuals-lab.js maFixtureType).
 *
 * A .gdtf file is a zip with description.xml (GDTF 1.2). Each function sits on
 * the nearest standard GDTF attribute, so a desk files it in a familiar feature
 * group, and channel functions and sets carry backdrop's names.
 */
const zlib = require('zlib');

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// The standard attributes the fixtures use (GDTF Annex B)
const ATTRIBUTES = {
  Dimmer: { pretty: 'Dim', feature: 'Dimmer.Dimmer', unit: 'LuminousIntensity' },
  ColorAdd_R: { pretty: 'R', feature: 'Color.RGB', group: 'ColorRGB', unit: 'ColorComponent', color: '0.64,0.33,21.3' },
  ColorAdd_G: { pretty: 'G', feature: 'Color.RGB', group: 'ColorRGB', unit: 'ColorComponent', color: '0.3,0.6,71.5' },
  ColorAdd_B: { pretty: 'B', feature: 'Color.RGB', group: 'ColorRGB', unit: 'ColorComponent', color: '0.15,0.06,7.2' },
  Effects1: { pretty: 'FX1', feature: 'Beam.Beam' },
  Effects1Rate: { pretty: 'FX1 Rate', feature: 'Beam.Beam', unit: 'Frequency' },
  Effects1Adjust1: { pretty: 'FX1 Adjust1', feature: 'Beam.Beam' },
  Effects1Adjust2: { pretty: 'FX1 Adjust2', feature: 'Beam.Beam' },
  Effects1Adjust3: { pretty: 'FX1 Adjust3', feature: 'Beam.Beam' },
  Effects1Adjust4: { pretty: 'FX1 Adjust4', feature: 'Beam.Beam' },
  Shutter1: { pretty: 'Sh1', feature: 'Beam.Beam' },
  Shutter1Strobe: { pretty: 'Strobe1', feature: 'Beam.Beam', main: 'Shutter1', unit: 'Frequency' },
  Shutter2: { pretty: 'Sh2', feature: 'Beam.Beam' },
  Shutter2Strobe: { pretty: 'Strobe2', feature: 'Beam.Beam', main: 'Shutter2', unit: 'Frequency' },
  Control1: { pretty: 'Ctrl1', feature: 'Control.Control' },
  Control2: { pretty: 'Ctrl2', feature: 'Control.Control' },
  Control3: { pretty: 'Ctrl3', feature: 'Control.Control' },
};

// Fixed ids, so a desk sees a downloaded file again as the same fixture type
const IDS = {
  Control: '6F3B2C1A-4D5E-4F60-9A1B-2C3D4E5F6071',
  Visuals: '6F3B2C1A-4D5E-4F60-9A1B-2C3D4E5F6072',
  Grid: '6F3B2C1A-4D5E-4F60-9A1B-2C3D4E5F6073',
  Strobe: '6F3B2C1A-4D5E-4F60-9A1B-2C3D4E5F6074',
};

const IDENTITY = '{1,0,0,0}{0,1,0,0}{0,0,1,0}{0,0,0,1}';
const at = (x, y, z = 0) => `{1,0,0,${x}}{0,1,0,${y}}{0,0,1,${z}}{0,0,0,1}`;

/**
 * One channel function (a DMX range with one attribute):
 *   { name, attribute, from, phys: [from, to], sets: [{ name, from }] }
 * A set runs to the next set's start; sets name what a value does.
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
    return `
            <ChannelFunction Name="${esc(f.name)}" Attribute="${f.attribute}" OriginalAttribute="" DMXFrom="${f.from}/1" Default="${f.default ?? f.from}/1" PhysicalFrom="${pFrom}" PhysicalTo="${pTo}" RealFade="0" RealAcceleration="0">${sets}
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
 * description.xml for one fixture type. channels: [{ offset, functions }] on the
 * body; cells (Grid): { count, cols, offset, functions } adds count cell
 * geometries of one channel each right after the body's channels, which a desk
 * shows as subfixtures.
 */
function description({ name, about, channels, cells = null }) {
  const body = channels.map((c) => ({ ...c, geometry: 'Body' }));
  const all = [...body, ...(cells ? [{ offset: 1, geometry: 'Cell', functions: cells.functions }] : [])];
  const used = [...new Set(all.flatMap((c) => c.functions.map((f) => f.attribute)))]
    .sort((a, b) => Object.keys(ATTRIBUTES).indexOf(a) - Object.keys(ATTRIBUTES).indexOf(b));
  const size = channels.length + (cells ? cells.count : 0);
  // Cells sit in rows like on the wall, 0.25 m apart, row 1 on top
  const refs = cells ? Array.from({ length: cells.count }, (_, i) => {
    const x = ((i % cells.cols) - (cells.cols - 1) / 2) * 0.25;
    const z = -Math.floor(i / cells.cols) * 0.25;
    return `
        <GeometryReference Name="Cell ${i + 1}" Geometry="Cell" Position="${at(x, 0, z)}">
          <Break DMXOffset="${channels.length + 1 + i}" DMXBreak="1"/>
        </GeometryReference>`;
  }).join('') : '';
  const width = cells ? cells.cols * 0.25 : 0.4;
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<GDTF DataVersion="1.2">
  <FixtureType Name="${esc(name)}" ShortName="${esc(name)}" LongName="backdrop ${esc(name)}" Manufacturer="backdrop" Description="${esc(about)}" FixtureTypeID="${IDS[name]}" Thumbnail="" RefFT="" CanHaveChildren="Yes">${attributeDefinitions(used)}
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
    <DMXModes>
      <DMXMode Name="${size}ch" Geometry="Body">
        <DMXChannels>${all.map(channelXml).join('')}
        </DMXChannels>
        <Relations/>
        <FTMacros/>
      </DMXMode>
    </DMXModes>
    <Revisions>
      <Revision Text="Made by backdrop" Date="2026-12-21T12:00:00" UserID="0" ModifiedBy="backdrop"/>
    </Revisions>
    <FTPresets/>
    <Protocols/>
  </FixtureType>
</GDTF>
`;
}

// --- The fixtures (same channel order as server.js DMX_FIXTURES) ---

const ONOFF = (off, on) => [set(off, 0), set(on, 128)];
const dimmer = (offset) => ({ offset, functions: [fn('Dimmer', 'Dimmer', 0, { sets: [set('Closed', 0), set('Open', 255)] })] });
const rgb = (offset) => ['R', 'G', 'B'].map((c, i) => ({
  offset: offset + i, functions: [fn(c === 'R' ? 'Red' : c === 'G' ? 'Green' : 'Blue', `ColorAdd_${c}`)],
}));

function controlFixture() {
  return description({
    name: 'Control',
    about: 'backdrop LED wall: GO, BACK, wall brightness, blackout',
    channels: [
      { offset: 1, functions: [fn('GO', 'Control1', 0, { sets: ONOFF('Rest', 'GO') })] },
      { offset: 2, functions: [fn('BACK', 'Control2', 0, { sets: ONOFF('Rest', 'BACK') })] },
      { offset: 3, functions: [fn('Brightness', 'Dimmer', 0, { sets: [set('Closed', 0), set('Open', 255)] })] },
      { offset: 4, functions: [fn('Blackout', 'Control3', 0, { sets: ONOFF('Off', 'Blackout') })] },
    ],
  });
}

// slots: [{ value, name }] from the Visuals lab, value = first DMX value of each visual
function visualsFixture(slots) {
  return description({
    name: 'Visuals',
    about: 'backdrop live visuals: select, RGB, second colour, speed, strobe, Control 1-3',
    channels: [
      { offset: 1, functions: [fn('Visual', 'Effects1', 0, { sets: [set('Keep', 0), ...slots.map((s) => set(s.name, s.value))] })] },
      ...rgb(2),
      { offset: 5, functions: [fn('Colour 2', 'Effects1Adjust4')] },
      { offset: 6, functions: [fn('Speed', 'Effects1Rate')] },
      { offset: 7, functions: [
        fn('Open', 'Shutter1', 0, { phys: [0, 0] }),
        fn('Strobe', 'Shutter1Strobe', 10, { phys: [1, 20] }),
      ] },
      { offset: 8, functions: [fn('Control 1', 'Effects1Adjust1')] },
      { offset: 9, functions: [fn('Control 2', 'Effects1Adjust2')] },
      { offset: 10, functions: [fn('Control 3', 'Effects1Adjust3')] },
    ],
  });
}

// shapes: names of the Shape ranges, 64 values each
function gridFixture({ shapes, cols, count }) {
  return description({
    name: 'Grid',
    about: `backdrop Grid: ${cols}x${count / cols} lights on the wall, one colour, a dimmer per cell`,
    channels: [
      { offset: 1, functions: [fn('Shape', 'Effects1', 0, { sets: shapes.map((s, i) => set(s, i * 64)) })] },
      ...rgb(2),
    ],
    cells: { count, cols, functions: dimmer(1).functions },
  });
}

function strobeFixture() {
  return description({
    name: 'Strobe',
    about: 'backdrop strobe over the wall: white strobe and black strobe, 1-12 Hz',
    channels: [
      { offset: 1, functions: [fn('White strobe', 'Shutter1', 0, { sets: [set('Off', 0), set('On', 1)] })] },
      { offset: 2, functions: [fn('White rate', 'Shutter1Strobe', 0, { phys: [1, 12] })] },
      { offset: 3, functions: [fn('Black strobe', 'Shutter2', 0, { sets: [set('Off', 0), set('On', 1)] })] },
      { offset: 4, functions: [fn('Black rate', 'Shutter2Strobe', 0, { phys: [1, 12] })] },
    ],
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

module.exports = { gdtf, controlFixture, visualsFixture, gridFixture, strobeFixture, crc32 };
