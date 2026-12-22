# DMX control (Art-Net)

backdrop listens for Art-Net on UDP port 6454, from any sender: a desk on the same network sends straight to it (broadcast or unicast to the box), no node needed. Set the universe in the DMX menu in backdrop's header (Art-Net numbering, from 0; `DMX_UNIVERSE` in .env is only the default, and empty switches DMX off). While nothing arrives on that universe, the menu lists the universes and senders it does hear, so a desk that counts universes from 1 is easy to spot. On the desk, backdrop is three fixtures, each patched from its own start address. Set the address in backdrop: the Control fixture in the DMX menu in backdrop's header, the Visuals fixture in the Visuals lab's DMX panel, the Grid fixture on the Grid page. Single channels can still be moved there, and a channel left empty is unused. Everything is saved in state.json.

**Patch all from channel 1** in the DMX menu lays the four fixtures out one after another on their own universe: Control 1-4, Visuals 5-14, Grid 15-34, Strobe 35-38. Patch them at the same addresses on the desk.

Each channel only takes over once its fader moves, so the web UI can still set things while the desk's faders rest. When Art-Net stops for 3 s, everything goes back to neutral, and the next packet only records the fader positions again.

### Control fixture (4 channels)

For every show. By default at channel 1 (`DMX_ADDRESS`).

| Fixture channel | Function | Behaviour |
|---|---|---|
| 1 | GO | Plays the next cue when the value rises past 50 % (128). Bring it back below 50 % to arm it again. |
| 2 | BACK | Plays the previous cue, same trigger as GO. From the first cue it wraps to the last one when the playlist loops; when stopped it goes to the last cue. |
| 3 | Brightness | The LED wall's brightness, 0-255 to 0-100 % on the NovaStar controller, for every cue. |
| 4 | Blackout | Same as the Black button in the header: past 50 % (128) fades the wall to black, back below 50 % fades it in again. Only the crossing counts, so the header button still works while the fader rests. |

Before Blackout was added the fixture had 3 channels. A saved Control fixture gets Blackout right after Brightness, and a Visuals fixture (and Grid fixture) that sat right after it moves up one channel, so nothing overlaps. Import the new Control fixture on the dot2 and repatch the fixtures that moved.

### Visuals fixture (10 channels)

By default right after the Control fixture (channels 5-14). It only acts while the wall is on the Visuals tab (setup/VISUALS.md), never on clips or stills.

| Fixture channel | Function | Behaviour |
|---|---|---|
| 1 | Visual select | 5-9 plays the first visual, 10-14 the second, and so on, up to 50 visuals (the Visuals lab lists each one's value: built-ins by file name, then your own by file name; the dot2 fixture names them); 0-4 keeps the current one. |
| 2-4 | Red, green, blue | The visual's colour, mixed like on any RGB fixture: the hue turns the visual's own colour slider, so its gradients and spread stay; less saturation fades it towards white, and the mix's brightness dims it (all at 0 is dark). |
| 5 | Colour | The visual's second colour (Marble's second colour), else its colour spread, for visuals with either. |
| 6 | Speed | Across the visual's speed range. The animation never jumps when it changes. |
| 7 | Strobe | 0-9 off, then 1-20 flashes per second. |
| 8-10 | Control 1-3 | Three visual-specific sliders, picked per visual in the Visuals lab under Desk faders (by default its main sliders, e.g. pattern, size or density). |

The lab's **Virtual desk** plays the Control and Visuals fixtures from the browser, to try them without the dot2.

### Grid fixture (20 channels)

By default right after the Visuals fixture (channels 15-34). It only acts while the wall is on the Grid tab, and then the wall shows 8×2 lights in one colour. Without the desk every cell is lit white; once Art-Net arrives the cells follow the fixture exactly (back to all white 3 s after it stops).

| Fixture channel | Function | Behaviour |
|---|---|---|
| 1 | Shape | 0-63 square, 64-127 circle, 128-191 triangle, 192-255 Fresnel (a stage light seen from the front: black housing, a ringed lens glowing in the colour, a wire safety mesh). |
| 2-4 | Red, green, blue | The colour of every cell. |
| 5-20 | Cell 1-16 | Each cell's dimmer, row by row from the top left (cell 1-8 the top row). |

The Grid used to be 12×4 (52 channels). A saved Grid start address stays where it is, so channels 21-52 after it are free now; import the new Grid fixture on the dot2 and repatch it.

The Grid page has its own **Virtual desk**: shape, colour, and click cells on and off.

### Strobe fixture (4 channels)

A white strobe and a black strobe over whatever the wall shows (cues, visuals, grid), as an OSD layer in mpv, in an even rhythm. Not while the wall is blacked out. Starts at channel 498 (`DMX_STROBE_ADDRESS`, 0 = unused) until it is patched in the DMX menu. There is a GDTF file; on the dot2, patch four generic dimmers.

| Ch | Function | Values |
|----|----------|--------|
| 1 | White strobe | intensity, 0 = off |
| 2 | White strobe rate | 0-255 = 1-12 flashes a second |
| 3 | Black strobe | intensity, 0 = off: the wall goes black and the picture only flashes through for 3 frames a beat |
| 4 | Black strobe rate | 0-255 = 1-12 cuts a second |

When both are up, the white strobe wins.

### GDTF fixture types

For desks that load GDTF (grandMA3, onPC included, and most current desks and visualisers), the DMX menu links one GDTF file per fixture: `/api/dmx/gdtf/control.gdtf`, `visuals.gdtf`, `grid.gdtf`, `strobe.gdtf` (manufacturer "backdrop"). Download the Visuals one again after adding visuals, so the names stay current. The dot2 can't load GDTF; it keeps its own files below.

| Fixture | Channel | GDTF attribute | Function |
|---|---|---|---|
| Control | 1 | Control1 (sets Rest / GO) | GO |
| Control | 2 | Control2 (sets Rest / BACK) | BACK |
| Control | 3 | Dimmer | Brightness |
| Control | 4 | Control3 (sets Off / Blackout) | Blackout |
| Visuals | 1 | Effects1 (one set per visual, 0 = Keep) | Visual select |
| Visuals | 2-4 | ColorAdd_R, _G, _B | Red, green, blue |
| Visuals | 5 | Effects1Adjust4 | Colour (second colour) |
| Visuals | 6 | Effects1Rate | Speed |
| Visuals | 7 | Shutter1, Shutter1Strobe from 10 (1-20 Hz) | Strobe |
| Visuals | 8-10 | Effects1Adjust1-3 | Control 1-3 |
| Grid | 1 | Effects1 (sets Square, Circle, Triangle, Fresnel) | Shape |
| Grid | 2-4 | ColorAdd_R, _G, _B | Red, green, blue |
| Grid | 5-20 | Dimmer of geometries Cell 1-16 (subfixtures) | Cell 1-16 |
| Strobe | 1 | Shutter1 | White strobe intensity |
| Strobe | 2 | Shutter1Strobe (1-12 Hz) | White strobe rate |
| Strobe | 3 | Shutter2 | Black strobe intensity |
| Strobe | 4 | Shutter2Strobe (1-12 Hz) | Black strobe rate |

GO, BACK and Blackout sit on Control attributes and the strobes on Shutter, so a desk's "Full" or grand master never fires them; it only moves Brightness and the Grid cells.

### dot2 fixture types

The Visuals lab has **Download Visuals fixture** (`/api/visuals/dot2.xml`) and **Download Control fixture** (`/api/visuals/dot2-control.xml`), the Grid page **Download Grid fixture** (`/api/grid/dot2.xml`): one MA fixture type (grandMA2 XML) each, with every visual named on the Visuals fixture's select channel and the Grid's cells as 16 subfixtures (Grid.1-16). Download the Visuals one again after adding visuals, so the names stay current.

To import: copy them to a USB stick in `dot2/library/`, then on the dot2 open Setup → Patch and Fixture Schedule → Add New Fixtures → Select other... → Import, pick the USB drive, manufacturer "backdrop", then "Control", "Visuals" or "Grid". Patch each at any address on the universe the node forwards, and enter the same addresses in backdrop.

dot2 only has its own attribute names, so the functions sit on the nearest ones:

| Fixture | Channel | On the dot2 | Function |
|---|---|---|---|
| Control | 1 | Prisma 1 (Beam view: Rest / GO) | GO |
| Control | 2 | Prisma 2 (Beam view: Rest / BACK) | BACK |
| Control | 3 | Dimmer | Brightness |
| Control | 4 | Prisma 3 (Beam view: Off / Blackout) | Blackout |
| Visuals | 1 | Gobo 1 (Gobo view, named buttons) | Visual select |
| Visuals | 2-4 | Color RGB | Red, green, blue |
| Visuals | 5 | Color 1 | Colour (second colour) |
| Visuals | 6 | Gobo 1 position | Speed |
| Visuals | 7 | Shutter (Beam view) | Strobe |
| Visuals | 8 | Gobo 2 | Control 1 |
| Visuals | 9 | Gobo 2 position | Control 2 |
| Visuals | 10 | Gobo 3 | Control 3 (what Control 1-3 move per visual is shown in the lab) |
| Grid | 1 | Gobo 1 (named buttons) | Shape |
| Grid | 2-4 | Color RGB | Red, green, blue |
| Grid | 5-20 | Dimmer of subfixtures .1-.16 | Cell 1-16 |

If an import fails, patch generic fixtures from the dot2 library at the same channels instead (dimmers for GO, BACK, brightness, blackout and select, an RGB LED, more dimmers for the rest); everything works, only the names are missing.
