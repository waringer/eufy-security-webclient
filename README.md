# Eufy Security Web Client

A web-based client and video transcoding server using [eufy-sdk](https://github.com/mega-yfue/eufy-sdk), enabling live video streaming, device control, and H.265 to H.264/AAC transcoding via ffmpeg. This project provides a simple web UI for interacting with Eufy security cameras and connects directly to the Eufy Cloud.

## Features
- **Live video streaming** from Eufy cameras with H.265 to H.264/AAC transcoding (supports both H.265 and H.264 streams)
- **Automatic snapshot extraction** from video stream with adaptive keyframe detection
- **Device selection and control** via intuitive web UI
- **Station overview**: all cameras of a HomeBase with their current picture, its age, battery and WiFi
- **Comprehensive device property display** with collapsible, grouped sections and pinning support
- **Usable on phones**: one-column layout with pan and tilt buttons on narrow screens
- **Theme switcher** with light and dark mode support (persisted in browser)
- **Fast, low-latency playback** using Media Source Extensions (MSE)
- **Auto-reconnect** for WebSocket connections with visual countdown
- **Keyboard shortcuts** for PTZ control and camera presets
- **Event history** of each camera, read from the HomeBase: one day at a time with thumbnail, time and duration
- **Detection details per event**: what the station's AI recognised (person, vehicle, pet, sound) including the names of recognised persons and the detection pictures
- **Event recordings**: play the recording of an event in the browser or download it as MP4 (HomeBase 2 / 3)
- **Live update of the event list** when a new event of the shown camera arrives
- **Real-time notifications** for motion, person, pet, vehicle and sound detection events
- **Smart picture update detection** with hash-based change tracking
- **Dynamic transcoding configuration** via REST API and web UI
- **Hardware acceleration** with Intel GPUs (VAAPI) for decoding, scaling and encoding on weak CPUs
- **Debug view** in the web UI with the client log and the live server log (level filter, download)
- **Log levels for server, ffmpeg and Eufy SDK** set in the web UI, applied without restart
- **Optional login** and protection against access by other web sites, see [Security](#security)
- **Health check endpoint** for monitoring server status
- **Docker support** for easy deployment
- **Modular architecture** with separated UI, video, and WebSocket logic

## Project Structure
```
eufy-security-webclient/
├── public/                # Static web UI files
│   ├── css/              # Stylesheets
│   │   ├── styles.css        # Base styles with CSS variables
│   │   ├── dark-theme.css    # Dark theme colors
│   │   └── light-theme.css   # Light theme colors
│   ├── js/               # Client-side JavaScript
│   │   ├── main.js               # Application initialization
│   │   ├── ui.js                 # UI event handling and DOM manipulation
│   │   ├── ui-config.js          # Configuration dialog
│   │   ├── ui-deviceproperties.js # Device property definitions and display
│   │   ├── ui-events.js          # Event list, event popup and live refresh
│   │   ├── ui-overview.js        # Overview of a station with its cameras
│   │   ├── ui-debug.js           # Debug view (client and server log)
│   │   ├── video.js              # Video player and MSE logic
│   │   ├── ws-client.js          # WebSocket client communication
│   │   └── theme-switcher.js     # Theme switching logic
│   ├── index.html        # Main HTML UI
│   ├── pin-empty.svg     # Pin icons of the property groups
│   ├── pin-filled.svg
│   └── favicon.ico       # Favicon
├── .github/workflows/     # GitHub Actions: builds and publishes the Docker image
├── server/                # Server-side modules
│   ├── access.js         # Origin check and optional login
│   ├── eufy-client.js    # Eufy Security Client integration
│   ├── eufy-sdk.js       # Loader for the ESM-only eufy-sdk
│   ├── cache.js          # Size limit of the event cache on disk
│   ├── events.js         # Event history, thumbnails, detection pictures and recordings of a station
│   ├── property-meta.js  # Device properties and their description for the web UI
│   ├── disk-usage.js     # Usage of the data folder and free disk space
│   ├── ffmpeg-report.js  # Size limited ffmpeg log at log level trace
│   ├── transcode.js      # FFmpeg transcoding and snapshot extraction
│   ├── ws-api.js         # WebSocket API server
│   ├── rest.js           # REST API and HTTP server
│   └── utils.js          # Utility functions and configuration
├── main.js                # Main server entry point
├── package.json           # Project dependencies
├── package-lock.json      # Exact dependency versions, used by the Docker build
├── Dockerfile             # Docker image configuration
├── docker-compose.yml     # Docker Compose setup
├── LICENSE                # BSD-3-Clause license
└── README.md              # This file
```

## Prerequisites
- **Eufy account credentials**: Username, password, and country code for Eufy Cloud authentication
- **Node.js >= 24.5** (required by eufy-sdk)
- **ffmpeg** (automatically installed in Docker)

## Installation

### 1. Docker (Recommended)

The image `ghcr.io/waringer/eufy-security-webclient` is built by GitHub Actions for every release, for `amd64` and `arm64` (64-bit).

| Tag | Content |
|-----|---------|
| `latest` | Newest release |
| `X.Y` (e.g. `0.8`) | Newest release of this version line |
| `X.Y.Z` (e.g. `0.8.5`) | Exactly this release |

The `arm64` image only gets an automatic start and transcoding test, it has not been tried on real devices. It has no hardware acceleration, so weak ARM boards may be too slow for live video.

The images are signed: `gh attestation verify oci://ghcr.io/waringer/eufy-security-webclient:latest --repo waringer/eufy-security-webclient` (GitHub CLI) checks that an image was built by the workflow of this repository.

#### Docker Compose
Download [docker-compose.yml](docker-compose.yml) to an empty folder and start the server on port `3001`:
```sh
docker compose up -d
```
Update to the newest release:
```sh
docker compose pull
docker compose up -d
```

#### Docker Run
```sh
docker run -d -p 3001:3001 \
  -v ./data:/app/data \
  ghcr.io/waringer/eufy-security-webclient:latest
```

#### Build the Image Yourself
In a clone of the repository, comment out `image` and enable `build` in `docker-compose.yml` (otherwise `--build` has no effect), then:
```sh
docker compose up -d --build
```
Or without Compose: `docker build -t eufy-security-webclient .`

#### Data and First Start
The `-v ./data:/app/data` volume mount ensures configuration and Eufy authentication data persist across container restarts.

**First-time setup**: Start the server and open the web UI. Without a Eufy account the configuration dialog opens by itself; enter the credentials there, a captcha or 2FA request of Eufy follows as a dialog. Alternatively create `data/config.json` before starting the server.

Set up a login as well, see [Security](#security).

### 2. Local (npm)

Install dependencies:
```sh
npm install
```
Run the server:
```sh
npm start
```
The web client will be available at [http://localhost:3001](http://localhost:3001).

## Configuration

Configuration is managed through `data/config.json`. Create this file before first run:

```json
{
  "EUFY_CONFIG": {
    "username": "your-eufy-email@example.com",
    "password": "your-eufy-password",
    "persistentDir": "./data",
    "country": "US"
  },
  "TRANSCODING_PRESET": "ultrafast",
  "TRANSCODING_CRF": "23",
  "VIDEO_SCALE": "1280:-2",
  "FFMPEG_THREADS": "4",
  "FFMPEG_SHORT_KEYFRAMES": false,
  "LIVE_MAX_MINUTES": 15,
  "HWACCEL": "none",
  "RECORDING_HWACCEL": "none",
  "RECORDING_PRESET": "veryfast",
  "RECORDING_SCALE": "1280:-2",
  "RECORDING_CRF": "23",
  "LOG_LEVEL": 2,
  "FFMPEG_LOG_LEVEL": "warning",
  "SDK_LOG_LEVEL": "off",
  "CACHE_MAX_MB": 1024
}
```

### Configuration Options

| Option                  | Default                | Description |
|-------------------------|------------------------|-------------|
| EUFY_CONFIG.username    | (required)             | Your Eufy account email |
| EUFY_CONFIG.password    | (required)             | Your Eufy account password |
| EUFY_CONFIG.persistentDir | ./data              | Directory for Eufy client data |
| EUFY_CONFIG.country     | DE                     | Country code (US, DE, UK, etc.) |
| TRANSCODING_PRESET      | ultrafast              | ffmpeg preset for transcoding |
| TRANSCODING_CRF         | 23                     | ffmpeg CRF value (quality, 0-51) |
| VIDEO_SCALE             | 1280:-2                | Video scaling `width:height` (`-2` = keep the aspect ratio, empty = no scaling). Only plain numbers, no ffmpeg expressions like `iw/2` |
| FFMPEG_THREADS          | 4                      | Number of ffmpeg threads (0-64, 0 = automatic) |
| FFMPEG_SHORT_KEYFRAMES  | false                  | Use short keyframes (true/false) |
| LIVE_MAX_MINUTES        | 15                     | Time limit of a live stream in minutes (0-1440, 0 = no limit), see [Time limit](#time-limit) |
| HWACCEL                 | none                   | Hardware acceleration of the live video: `none` (libx264) or `vaapi` (Intel GPU, see below) |
| RECORDING_HWACCEL       | none                   | The same for the conversion of H.265 event recordings to H.264 |
| RECORDING_PRESET        | veryfast               | ffmpeg preset for the conversion of event recordings with libx264 |
| RECORDING_SCALE         | 1280:-2                | ffmpeg video scaling of event recordings converted for the browser; empty = original size |
| RECORDING_CRF           | 23                     | Quality of event recordings converted for the browser (CRF, with VAAPI the quantizer) |
| LOG_LEVEL               | 2 (or `LOGGINGLEVEL`)  | Server log level (0=error, 1=warn, 2=info, 3=debug, 4=trace; 4 also writes a detailed ffmpeg log to `data/ffmpeg-logs`, at most 50 MB) |
| FFMPEG_LOG_LEVEL        | warning (or `FFMPEG_MINLOGLEVEL`) | ffmpeg log level (quiet ... trace) |
| SDK_LOG_LEVEL           | off                    | Eufy SDK log level (off, error, warn, info, debug) |
| CACHE_MAX_MB            | 1024                   | Size limit of the event cache in MB (100-1000000), see [Event List](#event-list) |

### Environment Variables

| Variable                | Default                | Description |
|-------------------------|------------------------|-------------|
| LOGGINGLEVEL            | 2                      | Initial server log level (0=error, 1=warn, 2=info, 3=debug, 4=trace); `LOG_LEVEL` in the configuration takes precedence |
| TRANSCODING_PRESET      | ultrafast              | ffmpeg preset for transcoding |
| TRANSCODING_CRF         | 23                     | ffmpeg CRF value (quality) |
| VIDEO_SCALE             | 1280:-2                | ffmpeg video scaling |
| FFMPEG_THREADS          | 4                      | Number of ffmpeg threads |
| FFMPEG_SHORT_KEYFRAMES  | false                  | Use short keyframes (true/false) |
| LIVE_MAX_MINUTES        | 15                     | Time limit of a live stream in minutes (0-1440, 0 = no limit) |
| HWACCEL                 | none                   | Hardware acceleration of the live video (`none` / `vaapi`) |
| RECORDING_HWACCEL       | none                   | Hardware acceleration of the conversion of event recordings (`none` / `vaapi`) |
| RECORDING_PRESET        | veryfast               | ffmpeg preset for the conversion of event recordings with libx264 |
| RECORDING_SCALE         | 1280:-2                | ffmpeg video scaling of event recordings converted for the browser; empty = original size |
| RECORDING_CRF           | 23                     | Quality of event recordings converted for the browser (CRF, with VAAPI the quantizer) |
| HWACCEL_DEVICE          | /dev/dri/renderD128    | VAAPI render device |
| LIBVA_DRIVER_NAME       | (auto)                 | VAAPI driver; set `i965` for older Intel GPUs (e.g. Braswell, Haswell) |
| FFMPEG_MINLOGLEVEL      | warning                | Initial ffmpeg log level; `FFMPEG_LOG_LEVEL` in the configuration takes precedence |
| STATIC_DIR              | ./public               | Path to static files |
| DATA_DIR                | ./data                 | Path for persistent configuration storage |
| CACHE_MAX_MB            | 1024                   | Size limit of the event cache in MB (100-1000000) |
| RECORDING_RATE_LIMIT    | 120                    | Requests per minute and client to `/event-video` (`0` = no limit). Behind a reverse proxy all clients share one limit |
| AUTH_USER, AUTH_PASSWORD | (none)                | Login for the web UI, streams and API, see [Security](#security). The server does not start if only one of them is set |
| ALLOWED_ORIGINS         | (none)                 | Comma separated origins of other web sites that may use the API, e.g. `https://dashboard.example.com` |

You can set these in your `docker-compose.yml`, Docker run command, or as environment variables locally.

**Note**: When settings are defined in both Environment Variables and `config.json`, values in `data/config.json` take priority over the Environment Variables.


**Note**: The configuration can be changed at runtime via the web UI (⚙ button) or the REST API. Changes are persisted to `data/config.json`. Changed transcoding settings restart a running ffmpeg, changed Eufy credentials reconnect to the Eufy Cloud, log levels apply at once.

### Hardware Acceleration (Intel VAAPI)
On weak CPUs (e.g. Celeron/Atom without AVX) decoding the H.265 stream of the camera is the main load. With `HWACCEL=vaapi` decoding, scaling and H.264 encoding run on the Intel GPU:

1. Pass the GPU into the container: `--device /dev/dri:/dev/dri` (Docker run) or the `devices` section in `docker-compose.yml`
2. Older GPUs need the i965 driver: `LIBVA_DRIVER_NAME=i965`; check the supported profiles with `apk add libva-utils && vainfo` in the container (`VAProfileHEVCMain : VAEntrypointVLD` and `VAProfileH264Main : VAEntrypointEncSlice` are needed)
3. Select "VAAPI" in the configuration dialog (or set `HWACCEL=vaapi`)

With VAAPI, `TRANSCODING_CRF` is used as constant quantizer (`-qp`); `TRANSCODING_PRESET` and `FFMPEG_THREADS` have no effect. The Docker image contains the Intel drivers (x86_64 only).

Event recordings have their own setting: `RECORDING_HWACCEL=vaapi` converts H.265 recordings on the GPU. If the GPU cannot do it, the server logs a warning and converts with libx264 (`RECORDING_PRESET`, `FFMPEG_THREADS`). The server log names the encoder that was used. A smaller `RECORDING_SCALE` shortens the conversion, a higher `RECORDING_CRF` makes the files smaller; the download is always the original. Changes apply to recordings that were not converted yet and do not interrupt the live video.

Tested with a Celeron N3150 (Braswell, i965 driver): `VIDEO_SCALE` `1152:-2` (half the camera resolution) runs with low CPU load.


## Usage

### Web Interface
1. Open the web client in your browser (default: [http://localhost:3001](http://localhost:3001))
2. Select a device from the dropdown menu in the sidebar
3. View detailed device properties in collapsible, grouped sections:
   - Click section headers to expand/collapse property groups
   - Click the pin icon 📌 to keep important sections always visible
   - Pinned sections remain open and are remembered in your browser
   - "HomeBase Storage" shows usage and health of the internal storage and the drive of a HomeBase 3 (also for the cameras behind it)
4. Click "Start Video" (next to the "Live" / "Events" switch) to begin streaming
5. Use the control buttons or keyboard shortcuts for PTZ and presets. On narrow screens, pan and tilt buttons are shown below the picture (beside it in landscape): a tap moves the camera one step, holding a button repeats it
   - **Lens**: a camera that can stream its lenses separately has a lens selection in the toolbar. All viewers of a camera share one stream, so the lens cannot be changed while somebody else is watching
   - **Calibrate**: calibrates the pan and tilt motors (only shown for cameras that support it, the camera moves)
6. Click ⚙ to adjust the configuration (account, video, recordings, storage, logging) in real-time (if available). Only changed settings are sent; the dialog tells beforehand when saving restarts a running video or reconnects to the Eufy Cloud
7. Use the theme toggle button (🔆/🌙) to switch between light and dark mode
8. Use the "Live" / "Events" switch in the toolbar to change between the live view and the event list ("Debug" is added in debug mode)

The ⏻ icon at the right of the header shows the connection to the server (green = connected, orange = connecting, red = disconnected); click it to disconnect or connect.

**Note**: Device selection and the device refresh button are locked while video is streaming to prevent conflicts. Stop the video before switching devices.

### Station Overview
Select the HomeBase in the device list to see all cameras behind it:
- **Picture**: the latest event picture or the snapshot of the last live video, whichever is newer, with its age (the tooltip shows the exact time). The age of an event picture assumes that the browser and the station use the same time zone
- **Battery and WiFi**, for cameras that report them; a battery below 20 % is highlighted
- **Click a picture** to open the camera, or ▶ to open it and start the live video. "Overview" in the toolbar of the camera leads back; like the device list it is locked while video is streaming
- **Live update**: a tile changes its picture and is highlighted for a moment when a new one arrives. Opening the overview also asks the station for newer event pictures (at most every 5 minutes)

### Direct Video Stream Access
With a [login](#security) the player has to send it, e.g. `http://user:password@localhost:3001/<SERIAL_NUMBER>.mp4`.

You can access the transcoded video stream directly without using the web interface:
- **URL format**: `http://localhost:3001/<SERIAL_NUMBER>.mp4`
- **Example**: `http://localhost:3001/T8410P11234567890.mp4`
- **Single lens**: `?view=<lens id>` shows one lens of a multi-lens camera, `?view=all` all of them; without it the client joins the running stream

This allows you to:
- Open the stream directly in **VLC Media Player** or other media players
- Embed the stream in your own applications
- View the stream in a browser's native video player
- Use it with home automation systems or monitoring dashboards

The stream will start automatically when accessed and uses fMP4 format with H.264 video and AAC audio.

### Time Limit
A live stream ends after `LIVE_MAX_MINUTES` (default 15), so a forgotten browser tab does not keep the camera running. The limit starts with the first viewer and applies to all viewers of the stream; further viewers and quick reconnects do not extend it. The web UI shows the reason and does not reconnect, start the video again to continue.

With `0` a stream runs as long as somebody is watching. That also applies to battery cameras and can drain them.

### Automatic Snapshots
The server automatically extracts high-quality JPEG snapshots from the video stream:
- Uses **adaptive keyframe detection** to identify I-frames with best quality
- Snapshots are saved to `data/snapshots/<SERIAL_NUMBER>.jpg`
- Automatically updated whenever a device is streaming
- Available for all WebSocket clients via picture property updates

### Event List
The "Events" view shows the events of the selected camera that are stored on its HomeBase. With the HomeBase selected it shows the events of all cameras in one list, each with the name of its camera:
- **One day at a time**: step a day or a week back and forth, jump to today or reload the list
- **Each event** shows its thumbnail, start time, duration and what was detected, e.g. `Person, Pet` or `Person (Alex)` for a recognised person
- **Click an event** to open its image in a popup; the detection pictures (the parts of the image the AI recognised something in) are shown below it. The arrow keys or the buttons step through the events of the day, Escape closes the popup
- **Recording**: events with a recording on the station are marked with ▶ in the list. In the popup, the play button on the image (or a click on the image) plays it, the download icon next to the close cross saves the original of the camera as MP4. An H.265 recording is not converted for the download, so it is available much sooner, smaller and in full quality, but the player has to support H.265 (e.g. VLC). The first request takes a few seconds, because the station sends the recording at about twice real time and the server then packs it into an MP4. Meanwhile the popup shows what the server is doing (waiting for other requests of the station, loading, converting H.265 to H.264) and how far it is; the server log tells how long each step took
- **Live update**: while the list of today is shown, it reloads in the background when a new event of that camera (or of any camera of the HomeBase) arrives (several times, because the station completes an event only after its recording has ended)

The event history and the pictures are read from the station over P2P and cached in `data/event-thumbs` and `data/event-crops`. Recordings are cached in `data/event-recordings`: the original, and for an H.265 recording that was played also its H.264 version, because not every browser can play H.265.

The cache is limited to `CACHE_MAX_MB` (default 1 GB): a quarter for the pictures, the rest for the recordings. When a part is full, its oldest files are deleted; they are read from the station again when needed, as long as it still has the event. While a recording is prepared, its temporary files need additional space.

**Note**: The detection details need a station that answers the combined event query of the Eufy app (verified with a HomeBase 3). Other stations show the event list without them. Person, vehicle, pet and sound were checked against the Eufy app; crying and package detections are mapped but not verified.

**Note**: Recordings are available for cameras behind a HomeBase 2 or HomeBase 3 (internal storage or hard disk), and only for finished events.

### Notifications
The web client displays real-time notifications for:
- **Motion detection events**
- **Person and stranger detection events**
- **Pet, vehicle, sound and crying detection events**

The browser's native notification system is used. Browsers only allow it for pages opened via HTTPS or `localhost`, and the web client has to be open. Chrome on Android does not show these notifications.

### Keyboard Shortcuts
- **Arrow Keys**: PTZ control (Pan/Tilt - Up/Down/Left/Right)
- **Home Key**: Activate guard/patrol mode (camera scans right-left-center)
- **Numpad 1-6**: Quick access to camera presets (positions 1-6)

**Note**: Keyboard shortcuts only work when PTZ controls are available for the selected device, and not while a dialog is open.

### API Endpoints
With a [login](#security) all endpoints except `/health` need HTTP Basic authentication.

- **GET /health**: Health check endpoint returning the connection, stream and transcoding status (without login only `status`)
- **GET /config**: Get current configuration. The Eufy password is not included, `EUFY_CONFIG.passwordSet` tells whether one is set
- **POST /config**: Update configuration (JSON body). An empty or missing `EUFY_CONFIG.password` leaves the password unchanged; `EUFY_CONFIG.persistentDir` can only be set in `config.json`. Only the given options are changed. Invalid values are refused with status 400, `invalidFields` lists the options
- **GET /:serialNumber.mp4**: Video transcoding stream endpoint (e.g., `/T8410P11234567890.mp4`)
- **GET /device-picture/:serialNumber**: Current JPEG of a camera, its latest event picture or snapshot, whichever is newer
- **GET /event-thumb/:recordId**: JPEG thumbnail of an event (only for events of a list the server delivered)
- **GET /event-crop/:pictureId**: JPEG detection picture of an event (only for events of a list the server delivered)
- **GET /event-video/:recordId**: MP4 recording of an event, with Range support for seeking; `?download=<name>` sends it as file `<name>.mp4`, `?original=1` delivers the video as the camera recorded it instead of H.264 (only for events of a list the server delivered; at most 120 requests per minute and client, see `RECORDING_RATE_LIMIT`)
- **GET /disk-usage**: Usage of the data folder per area with its limit, and free space of the disk (bytes)
- **GET /logs**: The last 1000 server log entries as text file
- **Static files**: All files in `/public` are served at the root path

### WebSocket API
The server provides a JSON-based WebSocket API at `ws://localhost:3001/api` for:
- Real-time device status updates
- Camera control commands
- Event notifications (motion, person, pet, vehicle, sound detection)
- Event history of a device, or of all cameras behind a station (`device.get_events`)
- Cameras behind a station with name, battery, WiFi and the version and time of their current picture (`station.get_cameras`); the `start_listening` result lists the serial numbers per station as `stationCameras`. The event `picture time` tells that the time of a camera's event picture became known
- Storage report of a HomeBase 3 (`station.get_storage`)
- Calibration of the pan and tilt motors (`device.calibrate`)
- State of the Eufy login: part of the `start_listening` result (`unconfigured`, `connecting`, `captcha`, `2fa`, `ok`, `error`), changes are sent as events (`login state`, `captcha request`, `verify code request`, `login ok`, `login error`). The devices are listed once it is `ok`; until then device commands fail with `Not connected to Eufy`
- Start the Eufy login over after an error or for a new captcha / 2FA code (`driver.connect`)
- P2P connection of each station, direct or via relay (`driver.get_p2p_status`, changes are sent as `p2p path` event)
- Progress of a recording the server prepares for `/event-video`: event `recording progress` with `recordId`, `stage` (`waiting`, `downloading`, `converting`, `packing`) and `percent` (`null` if unknown)
- Server log (`log.subscribe` sends the buffered entries and then every new one, `log.unsubscribe` stops it)

See [server/ws-api.js](server/ws-api.js) and the command handlers in [server/eufy-client.js](server/eufy-client.js) for details.

## Development

### Debug Mode
Open the configuration dialog (⚙) and enable "Show debug tab" in the "Logging" section. The setting is stored per browser. It turns on detailed console logs and adds a "Debug" view next to "Live" / "Events" with:
- the P2P connection of each station: direct or via relay, and since when
- the storage of the server: size and limit of the event cache and the ffmpeg trace log, and the free disk space (red if the disk would be full before the limits take effect); the arrow button shows the details
- the client log (requests and received data of this web client)
- the server log (the last 1000 entries, then live), with a level filter and a download (`GET /logs`)

The server, ffmpeg and Eufy SDK log levels are set in the same dialog and apply without restarting the server (a running ffmpeg is restarted for a new ffmpeg level). The Eufy password is masked in the server log.

**Note**: The server log is visible to everyone who can open the web UI. With the Eufy SDK log level `debug`, SDK internals are logged as well; use it for troubleshooting only.

### Architecture
The project follows a modular architecture:

**Backend (Node.js):**
- **main.js**: Main entry point, initializes all modules
- **server/eufy-client.js**: Integration with @mega-yfue/eufy-sdk (login incl. captcha/2FA, livestream, events)
- **server/eufy-sdk.js**: Loads the ESM-only SDK into the CommonJS server
- **server/access.js**: Origin check and optional login for HTTP and WebSocket
- **server/events.js**: Event history, thumbnails and detection pictures, read from the station over P2P
- **server/cache.js**: Keeps the cached event pictures and recordings within the size limit
- **server/property-meta.js**: Device properties and their description for the generic property display
- **server/transcode.js**: FFmpeg transcoding engine
- **server/disk-usage.js**: Usage of the data folder and free disk space for the debug view
- **server/ffmpeg-report.js**: Detailed ffmpeg log at server log level trace, rotated by size
- **server/ws-api.js**: WebSocket API server for JSON-based communication
- **server/rest.js**: REST API and HTTP server with static file serving
- **server/utils.js**: Configuration management, logging (log levels, log buffer for the web UI, SDK logger)

**Frontend (Browser):**
- **js/main.js**: Application initialization and configuration
- **js/ui.js**: UI event handlers and DOM manipulation
- **js/ui-config.js**: Configuration dialog: fields, validation and change detection
- **js/ui-deviceproperties.js**: Device property definitions, formatting, and grouped display logic
- **js/ui-events.js**: Event list with day navigation, event popup and live refresh
- **js/ui-debug.js**: Debug view with client log and live server log
- **js/video.js**: Video player implementation using Media Source Extensions (MSE)
- **js/ws-client.js**: WebSocket client for server communication
- **js/theme-switcher.js**: Theme switching logic with localStorage persistence
- **css/styles.css**: Base styles with CSS variables
- **css/dark-theme.css**: Dark theme color scheme
- **css/light-theme.css**: Light theme color scheme
- **index.html**: UI structure

All code, comments, and variables are in English. The UI labels and messages are also in English by default.

## Security
Whoever can use this server sees your cameras and recordings and can move the cameras. By default there is **no login**: everybody in your network has access.

- **Set a login** with `AUTH_USER` and `AUTH_PASSWORD`. It protects the web UI, streams, recordings, the API and the WebSocket (HTTP Basic). After 20 wrong passwords within a minute a client address (with IPv6 its /56 subnet) is blocked until that minute is over.
- **Do not expose the port to the internet.** Use a VPN, or a reverse proxy with HTTPS and a login: without HTTPS, passwords and video are sent unencrypted.
- **Behind a reverse proxy**, pass the original `Host` header on (nginx: `proxy_set_header Host $http_host;`) and forward WebSockets. Otherwise the server takes its own pages for a foreign web site; adding the public address to `ALLOWED_ORIGINS` helps as well. All clients share the limit for wrong passwords then.
- **Other web sites** cannot read data, connect to the WebSocket or change settings, unless their origin is listed in `ALLOWED_ORIGINS`. They can still embed a stream (`<video src="...">`) and so start it if no login is set. Without a login, a DNS rebinding attack can bypass the origin check.
- **The data folder** contains your Eufy password and login tokens in plain text. Keep it private and out of public backups.
- **The container runs as root**, so that it can use existing data folders and the GPU device. If the data folder belongs to another user, you can run it as that user with `user: "1000:1000"` in `docker-compose.yml` (hardware acceleration also needs the group of `/dev/dri/renderD128` in `group_add`).

**Updating from version 0.8.0 or older**: these versions sent the Eufy password to every client that asked for the configuration, including web sites opened in a browser of the same network. Change your Eufy password after the update. `GET /quit` was removed, stop the container or process instead. Other web sites that use the API have to be listed in `ALLOWED_ORIGINS` now. `VIDEO_SCALE` only accepts plain numbers; an ffmpeg expression in an existing configuration is replaced by `1280:-2`.

## Notes
- **Direct Eufy Cloud connection**: This server connects directly to the Eufy Cloud using your credentials. No separate eufy-security-ws server is needed.
- **Only one device can be streamed at a time** per server instance. If multiple clients try to access different devices simultaneously, the second request will be rejected with a 409 Conflict error.
- **Persistent authentication**: Eufy authentication tokens are stored in `data/eufy-session.json`; captcha / 2FA requests on first login are answered in the web UI and persist across restarts.
- For production deployments, adjust configuration settings for optimal performance and quality
- ffmpeg is automatically installed in the Docker image
- Configuration changes made via the web UI are persisted to `data/config.json` and survive restarts

## Troubleshooting

### Video not playing
- Verify ffmpeg is installed (for local installations)
- Check browser console for errors
- Check the server log for ffmpeg messages; raise the ffmpeg log level for more details
- If you get a 409 error, another device is currently streaming - wait until it finishes
- Ensure the selected device supports video streaming

### Connection issues
- Verify Eufy credentials in `data/config.json` are correct
- Check the server log for authentication errors (debug view in the web UI, or the console / `docker logs`); set the Eufy SDK log level to `debug` for details of the login
- Ensure port 3001 is not blocked by firewall
- Captcha and 2FA requests of the Eufy login are shown as a dialog in the web UI. If the code expired, request a new one there; "Change account" opens the configuration. A closed dialog can be opened again with the button above the content
- After a failed Eufy login (wrong password, cloud not reachable, session taken over by another client) the web UI shows the reason with a "Retry login" button. The server does not log in again by itself, because repeated logins make Eufy ask for captchas
- WebSocket connections reconnect automatically: after 5 seconds, then with growing waits of up to a minute. The status bar shows the reason; click ⏻ to cancel, and again to connect at once
- "Login required" in the status bar: the server refused the login (`AUTH_USER` / `AUTH_PASSWORD`), there are no further attempts until you click ⏻ or reload the page
- "WebSocket refused" in the status bar: the server is reachable but does not accept the WebSocket, usually because of a reverse proxy, see [Security](#security)

### Performance issues
- Adjust TRANSCODING_PRESET to a faster preset (e.g., `superfast` or `ultrafast`)
- Increase FFMPEG_THREADS based on your CPU cores
- Lower VIDEO_SCALE resolution if needed
- Use Intel GPU hardware acceleration (`HWACCEL=vaapi`, see Configuration) on weak CPUs
- Use the Config UI to fine-tune transcoding parameters in real-time

### "UDP receive buffer below … requested" warning
The Eufy SDK asks for a 4 MiB UDP receive buffer for the P2P video connection. The Linux kernel caps this at `net.core.rmem_max` (default ~208 KiB, logged as `granted 425984`). With the smaller buffer, bursts of video data (keyframes) can be dropped, which shows up as artefacts or freezes in live video.

`net.core.rmem_max` is a host-wide setting: it cannot be changed from inside the container, and `sysctls:` in `docker-compose.yml` does not work for this key. Raise it on the Docker host instead:

```bash
echo 'net.core.rmem_max=4194304' | sudo tee /etc/sysctl.d/99-eufy-udp.conf
sudo sysctl --system
docker compose restart
```

Check with `sysctl net.core.rmem_max`; after the restart the warning no longer appears in the log.

On Home Assistant OS (add-on) the host sysctls are not user-configurable. There the warning can be ignored as long as live video plays without artefacts.

### Event list issues
- "Events not available" means the station did not answer; the list needs a P2P connection to the HomeBase
- Events without a detection label: the station stored no detection for them, or it does not support the detection query
- A new event appears in the list a few seconds after it started; its duration and detections follow when the recording has ended

### Notification issues
- Open the web client via HTTPS or `localhost`; browsers block notifications on other plain HTTP addresses
- Ensure browser notifications are enabled for the site
- Chrome on Android does not support the notifications of this web client
- Check browser console for permission-related errors

### Multiple devices / concurrent streams
- The server supports **only one active stream at a time**
- Attempting to stream from a second device will return a 409 Conflict error
- Wait for the current stream to finish before starting a new one
- The device lock is released automatically after the stream ends

## License
BSD-3-Clause - See [LICENSE](LICENSE) file for details.

## Links
- [eufy-sdk](https://github.com/mega-yfue/eufy-sdk) - The SDK used to connect to Eufy (requires Node >= 24.5)

---

**Note on AI-Assisted Development**: AI tools (such as GitHub Copilot) were used as coding assistants during development. All code and documentation have been manually reviewed, tested, and refined by the author.
