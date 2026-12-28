# ArduPilot SITL Camera

A 3D FPV camera view for [ArduPilot SITL](https://ardupilot.org/dev/docs/sitl-simulator-software-in-the-loop.html), shown
as live video in the Mission Planner HUD.

![A simulated flight over a city, seen in the Mission Planner HUD](docs/hud.gif)

*Mission Planner HUD, 2× speed. Imagery © Mapbox, © Maxar; map data © OpenStreetMap contributors.*

SITL simulates the flight but gives you no picture. ArduPilot SITL Camera reads the telemetry, draws what the drone's camera would
see, and serves it as an MJPEG stream that Mission Planner can open. It only draws: it computes no physics and never
controls the vehicle.

- **The real place**: relief from the same elevation data SITL uses, aerial photos on the ground, buildings and woods
  from OpenStreetMap, trees and vehicles recognised in the photos.
- **No edges**: the world loads around the drone as it flies.
- **Smooth motion**: 50 Hz telemetry with interpolation, FPV and chase cameras, sun shadows, clouds.
- **Your mission in the frame**: numbered waypoints and the route line, read from the autopilot.
- **Works offline** with whatever is already cached; the demo mode needs neither SITL nor the internet.

## Requirements

- Node.js 22+
- Google Chrome or Microsoft Edge
- Mission Planner with SITL running ArduCopter (not needed for the demo)

Developed and tested on Windows, on the same machine as Mission Planner and SITL. If you use WSL, see [Troubleshooting](#troubleshooting).

## Quick start

Clone the repository and start the demo:

```sh
git clone https://github.com/alexvice02/ardupilot-sitl-camera.git
cd ardupilot-sitl-camera
npm install
npm run demo          # no SITL needed: a drone flies in circles
```

Open <http://127.0.0.1:8090/> in a browser to see the scene.

For a real flight:

1. In Mission Planner: Simulation → Multirotor, wait until it connects.
2. Run `npm start`. It connects to SITL at `127.0.0.1:5763` (falls back to 5762).
3. Flight Data → right-click the HUD → **Video → Set MJPEG source** → `http://127.0.0.1:8090/camera.mjpg` → OK.

To stop the video, choose the same menu item and press Cancel.

Around Canberra (SITL's default location in Mission Planner) aerial photos work without any key. For photos elsewhere,
add a [Mapbox token](#ground-imagery).

| URL | What it is |
|---|---|
| `http://127.0.0.1:8090/camera.mjpg` | the stream for Mission Planner |
| `http://127.0.0.1:8090/` | the same scene in a normal browser, with a debug overlay; sends no frames |
| `http://127.0.0.1:8090/api/status` | fps, render and JPEG encoding time (`render`), viewers, flight mode, age of the last message |

The server listens on `127.0.0.1` only.

## Options

Pass them after `--`, for example `npm start -- --camera chase`.

| Option | Default | Meaning |
|---|---|---|
| `--sitl host:port` | `127.0.0.1:5763` | SITL MAVLink TCP port |
| `--port N` | `8090` | HTTP port |
| `--camera fpv\|chase` | `fpv` | camera on the nose, or behind the drone |
| `--fov DEG` | `90` | horizontal field of view |
| `--tilt DEG` | `0` | FPV camera up-tilt |
| `--size WxH` | `960x540` | frame size |
| `--fps N` | `25` | frames per second |
| `--quality Q` | `0.75` | JPEG quality, 0.1 to 1 |
| `--terrain on\|off` | `on` | relief from elevation data |
| `--world osm\|generated` | `osm` | OpenStreetMap, or made-up villages and woods |
| `--imagery auto\|mapbox\|act\|off` | `auto` | source of the ground photos |
| `--vehicles on\|off` | `on` | 3D vehicles where the photos show them |
| `--ground-details on\|off` | `on` | road surfaces, markings, sports pitches, street furniture |
| `--demo` | | fake telemetry, no SITL |
| `--no-browser` | | do not start the headless renderer |
| `--browser PATH` | | a specific Chrome/Chromium executable |

## What you see

### Waypoints
The viewer reads the mission from the autopilot, as the Read button in Mission Planner does, and writes nothing.
The frame shows item numbers (as in Mission Planner's list), dashed lines down to the ground and a yellow route line from
Home. While the mission runs, the next waypoint is yellow and the passed ones are grey. The mission is read again when its
item count changes (that is, after a Write in Mission Planner), and every 15 s just in case.

### Terrain
SITL takes the ground from an elevation database (parameter `SIM_TERRAIN`, 1 by default): ground height = Home altitude +
the terrain difference between the point and Home. The viewer uses the same data (SRTM1 from `terrain.ardupilot.org`) and
computes the same 100 m grid (the default `TERRAIN_SPACING`), so the drone lands on the ground you see. Compared with
SITL's own `terrain/*.DAT` files, 98–99% of grid nodes are identical and the rest differ by 1 m. Hills smaller than the
grid are missing in SITL too.

Where this data does not exist (sea, north of 60°), the viewer falls back to AWS Terrain Tiles; heights may then differ by
a few metres. If SITL has `SIM_TERRAIN = 0`, run with `--terrain off`. With no data at all the ground stays flat.

The debug view shows both heights under the drone, and `/api/status` shows the ArduPilot one.

### Ground imagery
`--imagery` chooses the source:
- `auto`: the ACT Government's open aerial photos around Canberra (up to 7.5 cm/pixel, no key), Mapbox Satellite elsewhere
  if there is a token;
- `mapbox` / `act`: that source only;
- `off`: drawn grass with a grid. The same grass appears where a photo is missing or still loading.

**Mapbox token.** Get a public token (`pk.…`) at <https://console.mapbox.com/> and save it as the only line of
`mapbox-token.txt` in the project folder (or in the `MAPBOX_TOKEN` environment variable), then restart. A token with URL
restrictions will not work. The file is in `.gitignore`, and the token never reaches the page or the log.

Mapbox has a free monthly quota of 750,000 tiles, so the viewer counts its requests
(`cache/imagery/mapbox-usage.json`) and stops at 700,000. Deleting `cache/` resets the counter. The state is in
`/api/status` → `imagery`.

You use Mapbox under your own account and its terms. Note that the viewer caches Mapbox tiles for 30 days, longer than
Mapbox's own cache headers ask for (12 hours), recognises trees and vehicles in them, and shows no attribution in the video. Check
that this suits your use; the cache time is `maxAgeMs` in `src/imagery.js`.

The photo is sharpest under the drone (~12 cm/pixel below 150 m), then 0.5 m, 2 m and 8 m per pixel. Mapbox offers
~1–2 m/pixel everywhere and more detail only in some regions.

### Buildings and woods
Buildings, woods, single trees and tree rows come from OpenStreetMap through the [Overpass API](https://overpass-api.de/),
one 0.05° cell per request. Only the cell's coordinates are sent. Overpass is a free service with limits, so requests go
strictly one at a time, and after a "429 Too Many Requests" the viewer waits as long as the server asks (`Retry-After`).

- Outline, height, floors, roof shape and colours come from OSM tags where present. The rest is guessed from the type,
  area and shape (the same way every time), so buildings are plausible, not exact copies: houses with gabled and
  hipped roofs, apartment blocks with balconies, warehouses, shops, garages. Windows and doors are made up.
- Roofs take their colour from the aerial photo, unless a tree or shadow covers them there.
- Woods are planted with a fixed seed, so they look the same every time. Clearings stay empty, and there are no trees
  within 30 m of Home.
- The scene is empty where the map is empty. Near SITL's default location (the CMAC field in Canberra) the
  nearest mapped trees and buildings start ~800 m–1.2 km away.
- With no internet and no cache, and in the demo, you get a made-up world of villages and woods. It disappears as soon as
  the first OSM cell loads.

### Trees from photos
Where there are both photos and OSM data, the viewer finds tree crowns in the photo and puts 3D trees in their places
(within 1.4 km). Crown size and colour come from the photo; the height is guessed from the size. Trees do not grow through
buildings or duplicate those in OSM. The recognition is simple (dark green and rough means a crown), so a bush sometimes
becomes a tree, and a pale or leafless tree is missed. This costs ~200 tiles per new place. `--imagery off`
turns it off too.

### Vehicles
A small local model (`models/vehicles.onnx`, runs on the CPU, sends nothing anywhere) finds vehicles in the photos within
800 m. They become 3D vehicles in the same place, with the same direction and roughly the same colour. A new place is
analysed once in the background (0.3–0.9 s per ~200–250 m patch) and then comes from the cache until its photo changes.
Anything on a building outline is skipped. A photo does not show which end is the front: on roads the driving side decides, elsewhere
it is random. How the model was trained: [ml/README.md](ml/README.md).

### Roads, sports pitches, parks
The ground keeps the photo's colour, and the viewer adds what the photo cannot show:
- a surface material (asphalt, grass, earth, gravel, paving; real scans), chosen by the photo's colour and the map;
- on streets: a flat carriageway, kerbs, wheel tracks, patches and cracks (made up), centre and lane lines;
- on pitches and courts: their lines;
- goals, nets, hoops, street lamps, benches, fences and playgrounds where the map has them.

OSM road lines can be off by a few metres, so the viewer looks for the real road in the photo. Markings are a guess from the lane
count, drawn only where the photo is coarse and the road was found. Crossings and parking bays are never
invented. Trees are not placed on pitches or carriageways.

### Landmarks
- The H mark and the 30 m circle are at Home. The scene's origin is the EKF origin (`GPS_GLOBAL_ORIGIN`), which can be a few metres
  away.
- Poles 150 m from the takeoff point help match the frame with the map: **red is north**, **blue is east**, south and west are
  grey.

## Cache and network use

Everything downloaded is kept in `cache/`; delete the folder to clear it. When there is no internet, expired imagery and OSM
data are still used.

| Data | Kept for | Notes |
|---|---|---|
| Elevation, `cache/dem/` | forever | 5–10 MB per 1°×1° square |
| OpenStreetMap, `cache/osm/` | 30 days | 0.8–7 MB per cell |
| Photos, `cache/imagery/` | ACT 180 days, Mapbox 30 days | |
| Recognised vehicles, `cache/vehicles/` | until the photo changes | |

## Troubleshooting

**Notices in the frame**
- "No connection to SITL": the TCP connection to 5763/5762 failed, or the autopilot has been silent for
  over 3 s. The viewer retries every 1.5 s.
- "Waiting for position": connected, but the EKF (ArduPilot's position estimator) has no position yet, so
  LOCAL_POSITION_NED is not being sent. The drone stays at (0,0,0).

**The HUD is slow.** Try `--size 640x360`. Also check the log for the graphics card name: a SwiftShader warning means
the scene is being rendered on the CPU.

**WSL.** Run the viewer on Windows, not in WSL2. In the default NAT mode WSL2 cannot reach Windows' `127.0.0.1`, so it cannot
connect to a SITL started by Mission Planner.

## How it works

```
demo.js / mavlink.js ──msg──► server.js ──WS /telemetry──► web/main.js (headless Chrome)
                                            ▲                                 │ render → toBlob(JPEG)
Mission Planner ◄── /camera.mjpg ── mjpeg.js ◄──────── WS /frames ────────────┘
```

A headless browser does the drawing because a normal tab stops rendering when it is minimised or covered. The original
design document is [SPEC.md](SPEC.md).

**Server (`src/`)**
- `mjpeg.js` serves `multipart/x-mixed-replace` without chunked encoding, because the format is fitted to Mission
  Planner's parser (`CaptureMJPEG.cs`). Until there are frames it sends `assets/placeholder.jpg`. If there is no new frame for
  over 1 s it repeats the last one, since Mission Planner's read timeout is about 3 s. Slow viewers skip frames.
- `renderer.js` starts Chrome through playwright-core (falling back to Edge, then Playwright's Chromium), logs the graphics
  card, and restarts the browser if it crashes or sends no frames for 10 s.
- `mavlink.js` connects to SITL. It ignores Mission Planner's heartbeats, which SITL forwards to our port too. It takes
  the autopilot's `sysid`/`compid` and asks for ATTITUDE_QUATERNION and LOCAL_POSITION_NED at 50 Hz and
  GLOBAL_POSITION_INT at 5 Hz, again after every reconnect, SITL restart or silence. The only outgoing messages are
  `SET_MESSAGE_INTERVAL` and three that *read* the mission (`MISSION_REQUEST_LIST`, `MISSION_REQUEST_INT`,
  `MISSION_ACK`), from `sysid` 245 and with no heartbeat. Both the code and the tests enforce this.
- `ap-terrain.js` (with `web/ap-grid.js`) reproduces ArduPilot's terrain grid; `tiles.js` is the fallback elevation source.
- `imagery.js` serves photos from the cache or the source; `osm.js` does the same for OSM data.
- `vehicles.js` finds vehicles in the photos in a separate thread (`vehicles-worker.js`) and keeps their cache.

**Page (`web/`)**
- `frames.js` converts NED to Three.js (east = +X, north = −Z, up = +Y) and holds `TelemetryBuffer`, which shows the state
  ~100 ms in the past: lerp for position, slerp for rotation.
- `stream.js` decides what to load around the drone and what to drop. The 5×5 km ground follows the drone once
  it is 400 m off centre, and its edge is always beyond the fog. Elevation tiles load within ~3 km. OSM cells
  load within 2.5 km and unload beyond 4.5 km. The made-up world grows in 2×2 km squares, each with its own seed.
- `imagery.js` picks the photo tiles: four windows of different detail that follow the drone. `imagery-layer.js`
  updates the textures one tile at a time and provides the ground shader.
- `osm.js` turns OSM data into scene objects. `buildings.js` builds the geometry; `buildings-layer.js` draws façades in a
  shader and adds buildings gradually, in 400 m squares, so the frame does not freeze.
- `canopy.js` finds tree crowns in a background thread (`canopy-worker.js`); `photo-trees.js` places the trees.
- `vehicles.js` decides which vehicles to place; `vehicles-layer.js` draws them.
- `surface-worker.js` paints material and marking tiles in a background thread by the rules in `surface.js`;
  `roadfit.js` finds the road in the photo; `surface-layer.js` keeps the tiles in textures around the drone;
  `street-layer.js` builds goals, lamps, fences and so on.
- `layout.js` places the made-up world: ~2100 trees and ~260 buildings with a fixed seed. `scene.js` draws the scene with `InstancedMesh`.
- Shadows exist only around the drone, in an area that grows with altitude from ±60 m to ±400 m. In FPV the
  drone is invisible but its shadow is not. Clouds are drawn on an imaginary layer at 1.5 km, so they shift as you fly.

## Tests

```sh
npm test
```

## Data sources and credits

- Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL.
- ACT aerial photos © Australian Capital Territory and Aerometrex, CC BY.
- Satellite photos elsewhere: Mapbox Satellite, with your own token.
- Elevation: SRTM1 from `terrain.ardupilot.org`; fallback [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/)
  (Mapzen/Tilezen, AWS Open Data), which include SRTM, GMTED2010, ETOPO1 and national datasets
  ([full list and terms](https://github.com/tilezen/joerd/blob/master/docs/attribution.md)).
- Ground materials: made from CC0 scans by [Poly Haven](https://polyhaven.com/) and [ambientCG](https://ambientcg.com/).

This project is not affiliated with ArduPilot or Mission Planner.
