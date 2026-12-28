# SITL Viewer: a picture of the flight for Mission Planner

Specification for Claude Code. Put this file in an empty project folder as `SPEC.md`.

## 1. Goal

Mission Planner starts SITL (ArduCopter). The program reads telemetry from SITL, draws a 3D scene from the drone's camera and serves it as MJPEG. The user pastes the URL into Mission Planner and sees the flight in the HUD.

**Done when:** SITL is running, `npm start` has been run, `http://127.0.0.1:8090/camera.mjpg` is set in the HUD, and the picture moves with the drone in Auto, Guided and Loiter.

### What we do NOT do
- No physics. SITL computes the flight, we only draw it.
- No collisions: the drone may fly through a building.
- No control of the drone: no arming, mode changes, parameters or mission writes.
- No need for GStreamer, H.264 or RTSP.

## 2. Architecture

```
Mission Planner ──TCP 5760──► SITL (ArduCopter)
      ▲                          │ TCP 5763, MAVLink
      │ MJPEG                    ▼
      │                    Node.js server (127.0.0.1:8090)
      │                      │ WS /telemetry      ▲ WS /frames (JPEG)
      └── /camera.mjpg ◄─────┤                    │
                             ▼                    │
                       Three.js page in headless Chrome/Edge
```

A background headless browser draws the scene, because a normal tab stops rendering when it is minimised or covered by the Mission Planner window.

### Stack
- Windows, Node.js 22+, JavaScript (ESM), no bundler
- `three`, `ws`, `node-mavlink`
- `playwright-core` with an already installed browser: `channel: 'chrome'`, falling back to `'msedge'`
- Tests: the built-in `node --test`

### Structure
```
src/index.js        startup, arguments, clean shutdown
src/mavlink.js      connection to SITL, message parsing
src/server.js       HTTP + WebSocket
src/mjpeg.js        serving MJPEG
src/renderer.js     starting the headless browser
src/demo.js         fake telemetry without SITL
web/index.html
web/main.js         render loop, sending frames
web/scene.js        ground, objects, light
web/frames.js       coordinate conversion (pure functions)
test/
```

## 3. Connecting to SITL

- Mission Planner itself takes TCP **5760**. We connect as a client to **5763** (SITL's third serial port). Fallback: 5762.
- SITL may not be running yet, or may restart. Reconnect every 1–2 s without crashing the program.
- After the first HEARTBEAT from the autopilot (not from a GCS), take its `sysid`/`compid` and send `MAV_CMD_SET_MESSAGE_INTERVAL` (511). Repeat after every reconnect.

| Message | ID | Rate | Purpose |
|---|---|---|---|
| HEARTBEAT | 0 | default | mode, armed |
| ATTITUDE_QUATERNION | 31 | 50 Hz | rotation |
| LOCAL_POSITION_NED | 32 | 50 Hz | position, velocity |
| GLOBAL_POSITION_INT | 33 | 5 Hz | coordinates, altitude |

- The interval is in **microseconds**: 50 Hz = 20000.
- The only outgoing messages allowed: `SET_MESSAGE_INTERVAL`, and in stage 4 also the request to read the mission.
- Our `sysid`: 245. Not 255, because that is Mission Planner, and we could then mask its failsafe. Do not send heartbeats.
- LOCAL_POSITION_NED appears only once the EKF has a position. Until then show the drone at (0,0,0) with the notice «Очікування позиції» ("Waiting for position").

Copter modes (`custom_mode`): 0 Stabilize, 1 Acro, 2 AltHold, 3 Auto, 4 Guided, 5 Loiter, 6 RTL, 9 Land, 16 PosHold, 17 Brake.

## 4. Coordinates (the most common source of errors)

ArduPilot: NED (north, east, **down**), body FRD (forward, right, down).
Three.js: Y is up, the camera looks along −Z. We take: east = +X, north = −Z.

```js
// web/frames.js
export const nedToThree = (n, e, d) => [e, -d, -n];

// ATTITUDE_QUATERNION: q1=w, q2=x, q3=y, q4=z. Returns [x, y, z, w] for Three.js
export const quatToThree = (w, x, y, z) => [y, -z, -x, w];
```

Required direction tests:
- no rotation: the nose points north (−Z)
- heading 90° → nose to the east (+X)
- pitch +30° → nose up (+Y)
- roll +30° (right) → the right side goes down

**Smoothness:** do not draw the latest value directly. Keep a buffer by `time_boot_ms` and show the state with a delay of about 100 ms: lerp for position, slerp for rotation. If `time_boot_ms` goes backwards, SITL was restarted and the buffer must be cleared.

## 5. MJPEG for Mission Planner

The requirements come from Mission Planner's code (`ExtLibs/Utilities/CaptureMJPEG.cs`). Its parser is very simple, so the format must be exact:

- Response: `Content-Type: multipart/x-mixed-replace; boundary=frame`
- **The first bytes of the body are `--frame\r\n` straight away.** An empty line before the first boundary breaks the parser.
- `Content-Length` is required in every frame, in exactly this letter case.
- Exactly one `\r\n` after the JPEG.
- Frames must keep coming even when the drone stands still: reading has a timeout of about 3 s. If there is no new frame for over 1 s, repeat the last one.
- Do not gzip the response.

```js
// src/mjpeg.js
export const MJPEG_HEADERS = {
  'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
  'Cache-Control': 'no-store',
};

export const framePart = (jpeg) => Buffer.concat([
  Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
  jpeg,
  Buffer.from('\r\n'),
]);
```

- Slow viewer: if `res.writableNeedDrain`, skip the frame for that viewer instead of building up a queue.
- No frames yet: serve a built-in placeholder picture, not an error.
- Defaults: 960×540, 25 fps, JPEG quality 0.75. If the HUD is slow: `--size 640x360`.

## 6. Rendering

- `renderer.js` opens `/?headless=1`. Right after `renderer.render()` the page calls `canvas.toBlob('image/jpeg', 0.75)` and sends the Blob to WS `/frames`.
- Do not start a new `toBlob` until the previous one has finished.
- Log the graphics card name through `WEBGL_debug_renderer_info`. If it says SwiftShader, rendering runs on the CPU: print a warning.
- If the browser crashes, restart it.
- `http://127.0.0.1:8090/` in a normal browser shows the same scene for debugging but sends no frames.

### Scene, first version
The main thing is to **feel motion and height**:
- 4×4 km ground with a grid: thin lines every 10 m, thick ones every 100 m
- gradient sky, light fog, sun with shadows near the drone
- a few hundred trees and buildings (InstancedMesh) placed with a fixed seed
- a clear circle of 30 m radius around the takeoff point, with an H mark in the centre

### Cameras
- `fpv` (default): on the drone's nose, up-tilt `--tilt 0`, FOV 90
- `chase`: 6 m behind and 2 m above, follows the heading but not the roll

Do not draw a HUD in the frame: Mission Planner overlays its own.

## 7. Running

```
npm start                        SITL at 127.0.0.1:5763
npm start -- --camera chase
npm run demo                     no SITL, the drone flies in circles
npm test
```

Arguments: `--sitl host:port`, `--port 8090`, `--camera fpv|chase`, `--fov`, `--tilt`, `--size`, `--fps`.
The server listens on `127.0.0.1` only. Ctrl+C also closes the headless browser.
`GET /api/status` returns: whether SITL is there, age of the last message, mode, armed, fps, number of viewers.

### In Mission Planner
1. Simulation → Multirotor, wait for the connection.
2. `npm start`
3. Flight Data → right-click the HUD → **Video → Set MJPEG source**
4. Paste `http://127.0.0.1:8090/camera.mjpg` → OK. To stop the video: the same item → Cancel.

## 8. Stages

Do them one at a time. After each, stop and let the user check.

**Stage 1. Video without SITL.** Server, simple scene, headless rendering, MJPEG, `npm run demo`.
Check: the picture moves in the Mission Planner HUD for at least 5 minutes.

**Stage 2. A real flight.** MAVLink, coordinates, interpolation, reconnecting.
Check: Takeoff to 20 m, then Fly To Here to the east, north and up. The direction in the frame matches the map. Restarting SITL does not break the program.

**Stage 3. A decent picture.** Trees, buildings, shadows, sky, chase camera.
Check: the difference between 5, 20 and 100 m altitude is visible to the eye, and 25 fps holds.

**Stage 4. Optional.** Waypoints in the scene (reading the mission through MISSION_REQUEST_LIST), real terrain: satellite tiles and relief around Home.

## 9. Tests

- `frames.js`: the four checks from section 4
- MJPEG: read the stream the way Mission Planner does (header lines until an empty one, `Content-Length` bytes, one line) and get 3 whole JPEGs in a row
- MAVLink: a fake TCP server, a dropped connection, a successful reconnect and a repeated interval request
- no module sends any commands except those allowed in section 3

## 10. Rules for Claude Code

- The user is strong in web development but new to drones: briefly explain ArduPilot terms.
- Do not add dependencies outside the list without an explanation.
- Do not guess the `node-mavlink` API: look at the types and README in `node_modules`.
- A similar project for inspiration: https://github.com/Akceptor/rover-sim (a rover, its own physics). It has no licence file, so do not copy its code.

## 11. First request

> Read SPEC.md. Do only stage 1. First briefly describe the plan, then write the code and tests. At the end, tell me what to run and what I should see in Mission Planner.
