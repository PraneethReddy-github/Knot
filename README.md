# Knot

Knot is a browser-based room for sharing files and watching a video together. Create a room, then share its invite link or five-character code. Anyone with the invite can join while the room is open.

## Run locally

Use Node.js 20.19+ on the 20.x line, or Node.js 22.12+.

```sh
npm ci
npm run dev
```

Open `http://localhost:5173`. Open the invite in another tab or browser to try a transfer. The development server serves the app and room signaling on the same origin. Use HTTPS for testing across devices or serving the app publicly.

```sh
npm test
npm run build
npm start
```

The production server serves `dist/` and WebSocket signaling at `/ws` on port `8787`, or the port in `PORT`. `GET /api/status` reports the number of open rooms and connected peers. Run a single signaling instance per deployment because room membership lives in memory. The `render.yaml` blueprint builds and runs this server.

## Using a room

- **Files.** Choose or drop multiple files and pick one recipient or Everyone. Each recipient accepts or declines independently. The 512 MiB browser receive budget includes active transfers and completed downloads. Dismiss finished downloads to free room memory. With several offers waiting, **Accept all** takes every file that fits the browser budget. Finished downloads can be selected and saved as one ZIP archive or one after another. **Clear finished** dismisses every completed, declined, or failed row.
- **Large batches.** In desktop Chrome or Edge, **Save all to folder** asks for a folder once and writes every offer straight to disk, with no 512 MiB budget and no dialog per file. New offers keep saving there while **Save new files automatically** stays checked. Name clashes get a numbered copy, such as `IMG_0001 (2).jpg`, and existing files are never overwritten. The sender offers 32 files at a time and sends them one after another, so hundreds of photos can be queued at once. The screen stays awake while files move. Keep Knot open and in front on a phone, because a backgrounded mobile tab can lose its connection. Files above 512 MiB use direct-to-disk saving, up to 16 GiB. This requires a secure context and a recipient browser with a native save picker, such as desktop Chrome or Edge. Each sender-to-recipient connection carries its own copy.
- **Interrupted transfers.** Retry once the same peer reconnects. **Retry failed** resends every failed file, plus any declined automatically because the receiver was busy or out of room. Retry sends each file again from the beginning. An incomplete disk transfer is aborted, and the sender only sees completion after the recipient commits the file.
- **Video.** The host chooses a video the browser can play, then controls playback and seeking. Late guests join the current stream. Guests can unmute locally. Hosting requires a browser that can capture video from a media element, such as desktop Chrome or Edge. Guests receive a live WebRTC stream, so playback latency depends on the network and device.
- **Membership.** A room holds up to eight people, including the host. A brief signaling interruption can reconnect within the same tab. Leaving as host closes the room, and refreshing the host page starts a fresh browser session.

## Connect a media library

- **Jellyfin.** As host, expand **Watch from Jellyfin**, enter the server URL, and sign in with a Jellyfin user account that has playback access. Search the library and choose **Play in room**. Knot loads the original video into the host’s player, so the video must fit within 512 MiB and use a codec the host browser can play. [Jellyfin API](https://api.jellyfin.org/)
- **Immich.** Expand **Share from Immich**, enter the server URL and an Immich API key with `asset.read`, `asset.view`, and `asset.download`. Search by filename, preview a photo, and choose **Share photo** to send its original to the selected recipient. Imports are limited to 512 MiB. [Immich API](https://api.immich.app/)

Knot’s browser makes requests directly to your library. Use HTTPS or loopback HTTP for local development. For a library on another origin, configure its reverse proxy to allow Knot’s exact origin for CORS. Allow `GET`, `POST`, `OPTIONS`, and the `Authorization`, `Content-Type`, and `x-api-key` request headers. Library credentials stay in the current room tab and never go to peers or Knot’s signaling server.

## Network setup

The server relays room presence and WebRTC negotiation. Files and video use encrypted WebRTC channels. If two peers cannot connect directly, a configured TURN relay can carry the encrypted traffic.

By default, the app connects to `/ws` on its own origin. To run signaling separately, set `VITE_SIGNALING_URL` before building the app and use `npm run signal` on the signaling host. Use a `wss://` address when the app is served over HTTPS.

For coturn with shared-secret authentication, set `KNOT_TURN_URLS` to the relay’s comma-separated `turn:` or `turns:` URLs and set `KNOT_TURN_SECRET` to the shared secret on the signaling server. The server issues time-limited credentials to admitted room members. See `.env.example` for the variable names. Set these variables in the server process environment for `npm start` and `npm run signal`.

## Browser regression tests

Build first and make Playwright with Chromium available. Set `KNOT_PLAYWRIGHT_MODULE` to the path of an existing Playwright installation if it lives outside this project. Set `KNOT_BROWSER_CHANNEL=chrome` to use an installed Chrome. The media test uses FFmpeg to generate a short clip.

```sh
npm run build
npm run test:browser
npm run test:browser -- --large
npm run test:media
```

The browser suite checks multi-recipient delivery, concurrent files, and retry after cutting a guest’s local WebRTC and signaling connections. The optional large run writes and verifies a 3 GiB file. Headless Chrome substitutes its origin-private disk writer for the native save dialog. The media test uses local Jellyfin and Immich API fixtures.
