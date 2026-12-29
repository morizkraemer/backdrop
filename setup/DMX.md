# DMX control (Art-Net and sACN)

backdrop takes DMX over **Art-Net** (UDP 6454) or **sACN** (E1.31, UDP 5568), from any sender on the same network: a desk sends straight to it, no node needed. Pick the protocol and the universe in the DMX menu in backdrop's header. Art-Net counts universes from 0, sACN from 1; switching protocol keeps the same universe as desks count it (Art-Net 0 becomes sACN 1). `DMX_PROTOCOL` (artnet or sacn) and `DMX_UNIVERSE` in .env are only the defaults, and an empty `DMX_UNIVERSE` switches DMX off.

sACN arrives unicast to the box or multicast: backdrop joins the multicast group of the chosen universe (239.255.x.y). It plays one source; with several desks on one universe the packets mix, so give backdrop its own universe. Priority, preview data and sync packets are ignored.

backdrop listens to both protocols all the time. While nothing arrives on the chosen protocol and universe, the menu lists what it does hear (protocol, universe, sender), so a desk on the wrong universe is easy to spot.

On the desk, backdrop is **one fixture**, patched from one start address in one of two modes. Set the same start address and mode in the DMX menu (`DMX_ADDRESS` in .env is only the default start; saved in state.json):

- **Full, 36 channels**: everything: GO, BACK, brightness, blackout, the Wall channel, one RGB for the visuals and the Grid, the visuals, the Grid and the strobe.
- **Basic, 4 channels**: only GO, BACK, Brightness and Blackout, for a desk that just runs the cue list. backdrop ignores everything after channel 4, so other fixtures can sit right behind it.

Basic is the first 4 channels of Full, so both behave the same there.

Each channel only takes over once its fader moves, so the web UI can still set things while the desk's faders rest. When DMX stops for 3 s, everything goes back to neutral, and the next packet only records the fader positions again.

### Channels

| Ch | Function | Behaviour |
|---|---|---|
| 1 | GO | Plays the next cue when the value rises past 50 % (128). Bring it back below 50 % to arm it again. |
| 2 | BACK | Plays the previous cue, same trigger as GO. From the first cue it wraps to the last one when the playlist loops; when stopped it goes to the last cue. |
| 3 | Brightness | The LED wall's brightness, 0-255 to 0-100 % on the NovaStar controller, for every cue. |
| 4 | Blackout | Same as the Black button in the header: past 50 % (128) fades the wall to black, back below 50 % fades it in again. Only the crossing counts, so the header button still works while the fader rests. |
| 5 | Wall | Which tab is on the wall: 0-63 backdrop (leaves it to the tabs), 64-127 Cues, 128-191 Visuals, 192-255 Grid. Only moving into another range switches, so the tabs in the browser still work while the fader rests. GO and BACK still bring the wall back to Cues. |
| 6-8 | Red, green, blue | The colour of the visuals and of the Grid (one colour for both, see below). |
| 9 | Visual select | 5-9 plays the first visual, 10-14 the second, and so on, up to 50 visuals (the Visuals lab lists each one's value: built-ins by file name, then your own by file name; the fixture files name them); 0-4 keeps the current one. |
| 10 | Colour | The visual's second colour (Marble's second colour), else its colour spread, for visuals with either. |
| 11 | Speed | Across the visual's speed range. The animation never jumps when it changes. |
| 12 | Visual strobe | The visual's own strobe: 0-9 off, then 1-20 flashes per second. |
| 13-15 | Control 1-3 | Three visual-specific sliders, picked per visual in the Visuals lab under Desk faders (by default its main sliders, e.g. pattern, size or density). |
| 16 | Shape | The Grid's lights: 0-63 square, 64-127 circle, 128-191 triangle, 192-255 Fresnel (a stage light seen from the front: black housing, a ringed lens glowing in the colour, a wire safety mesh). |
| 17-32 | Cell 1-16 | Each Grid cell's dimmer, row by row from the top left (cell 1-8 the top row). |
| 33 | White strobe | Intensity, 0 = off. |
| 34 | White strobe rate | 0-255 = 1-12 flashes a second. |
| 35 | Black strobe | Intensity, 0 = off: the wall goes black and the picture only flashes through for 3 frames a beat. |
| 36 | Black strobe rate | 0-255 = 1-12 cuts a second. |

**Visuals (6-15)** only act while the wall is on the Visuals tab (setup/VISUALS.md), never on clips or stills. RGB is mixed like on any RGB fixture: the hue turns the visual's own colour slider, so its gradients and spread stay; less saturation fades it towards white, and the mix's brightness dims it (all at 0 is dark). A visual the desk switches to starts with its lab values, but keeps the desk's colour.

**Grid (6-8, 16-32)** only acts while the wall is on the Grid tab, and then the wall shows 8×2 lights in the RGB colour. Without the desk every cell is lit white; once DMX arrives the cells follow the fixture exactly (back to all white 3 s after it stops).

**Strobe (33-36)** is an OSD layer in mpv, so it flashes over whatever the wall shows (cues, visuals, grid), in an even rhythm. Not while the wall is blacked out. When both are up, the white strobe wins.

The Visuals lab and the Grid page show their channels live and each has a **Virtual desk** that plays the fixture from the browser, to try it without the desk.

### Before the one fixture

Up to December 2026 backdrop was four fixtures (Control 4, Visuals 10, Grid 20, Strobe 4 channels), each with its own address and the Visuals and Grid with their own RGB. A saved setup becomes the one fixture at the old Control address: in Full mode if the others followed right after Control (as "Patch all from channel 1" laid them out), else in Basic mode, so it never runs over other fixtures. On the desk, delete the four old fixtures and patch the new one at the address the DMX menu shows.

### GDTF fixture type

For desks that load GDTF (grandMA3, onPC included, and most current desks and visualisers), the DMX menu links `/api/dmx/backdrop.gdtf` (manufacturer "backdrop", fixture "backdrop", modes "Full 36ch" and "Basic 4ch"). Download it again after adding visuals or changing a visual's Desk faders, so the names stay current. The Grid cells are 16 geometries (subfixtures) Cell 1-16. The dot2 can't load GDTF; it has its own files below.

Every function has its own attribute, named for what it does, so the encoders read GO, Wall, Visual, Speed and so on, and the feature groups put them on these pages:

| Page (feature group) | Ch | Attribute | Function |
|---|---|---|---|
| Control | 1, 2 | GO, BACK (sets Rest / GO, Rest / BACK) | GO, BACK |
| Control | 4 | Blackout (sets Off / Blackout) | Blackout |
| Control | 5 | Wall (sets backdrop, Cues, Visuals, Grid) | Wall |
| Dimmer | 3 | Dimmer | Brightness |
| Dimmer | 17-32 | Dimmer of geometries Cell 1-16 | Grid cells |
| Color | 6-8 | ColorAdd_R, _G, _B | Red, green, blue |
| Color | 10 | Colour 2 | Second colour or colour spread |
| Video | 9 | Visual (one set per visual, 0 = Keep) | Visual select |
| Video | 11 | Speed | Speed |
| Video | 13-15 | Control 1-3 | Control 1-3 |
| Video | 16 | Shape (sets Square, Circle, Triangle, Fresnel) | Grid shape |
| Beam | 12 | Visual strobe | Visual strobe |
| Beam | 33-36 | White strobe, White rate, Black strobe, Black rate | Strobe |

**Control 1-3 and Colour 2 are named per visual.** Each has one channel function per visual (GDTF ModeMaster on Visual select), named for the slider it moves there, e.g. "Bands · Marble". When Visual select changes, the desk switches to that visual's function: on a grandMA3 the encoder's function list and its value line show the name. On Keep they're plain Control 1-3.

Only Brightness and the Grid cells are on Dimmer, so a desk's "Full" or grand master never fires GO, BACK, Blackout, Wall or the strobes. Home and storing every attribute still touch them, so on one fixture take care with those: storing only the attributes you mean (e.g. Visual alone) keeps the rest out of a cue.

### dot2 fixture types

The DMX menu, the Visuals lab and the Grid page link one MA fixture type (grandMA2 XML) per mode: `/api/dmx/dot2/full.xml` and `/api/dmx/dot2/basic.xml`, with every visual named on the select channel and the Grid's cells as 16 subfixtures (backdrop.1-16). Download Full again after adding visuals, so the names stay current.

To import: copy them to a USB stick in `dot2/library/`, then on the dot2 open Setup → Patch and Fixture Schedule → Add New Fixtures → Select other... → Import, pick the USB drive, manufacturer "backdrop", fixture "backdrop", then the mode "Full 36ch" or "Basic 4ch". Patch it at the address and universe set in backdrop's DMX menu.

dot2 only has its own attribute names, so the functions sit on the nearest free ones:

| Ch | On the dot2 | Function |
|---|---|---|
| 1 | Prisma 1 (Beam view: Rest / GO) | GO |
| 2 | Prisma 2 (Beam view: Rest / BACK) | BACK |
| 3 | Dimmer | Brightness |
| 4 | Prisma 3 (Beam view: Off / Blackout) | Blackout |
| 5 | Focus (named buttons: backdrop, Cues, Visuals, Grid) | Wall |
| 6-8 | Color RGB | Red, green, blue |
| 9 | Gobo 1 (Gobo view, named buttons) | Visual select |
| 10 | Color 1 | Colour (second colour) |
| 11 | Gobo 1 position | Speed |
| 12 | Shutter (Beam view) | Visual strobe |
| 13 | Gobo 2 | Control 1 |
| 14 | Gobo 2 position | Control 2 |
| 15 | Gobo 3 | Control 3 (what Control 1-3 move per visual is shown in the lab) |
| 16 | Gobo 3 position (named buttons) | Shape |
| 17-32 | Dimmer of subfixtures .1-.16 | Cell 1-16 |
| 33 | Iris | White strobe |
| 34 | Zoom | White strobe rate |
| 35 | Frost | Black strobe |
| 36 | Color 2 | Black strobe rate |

If an import fails, patch generic fixtures from the dot2 library at the same channels instead (dimmers for single channels, an RGB LED for 6-8); everything works, only the names are missing.
