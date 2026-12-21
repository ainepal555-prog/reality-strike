# REALITY STRIKE

**Camera-AR multiplayer shooting game for mobile browsers.** Your phone's back camera is the battlefield — real people standing in front of you, detected on-device, become the targets. No generic 3D stand-ins, no real weapons, no footage ever leaves your phone.

> Play with 2–15 phones in a private room: one host shares a code or QR, everyone joins, consents to camera tracking, and the server runs the round.

---

## Live demo

| | |
|---|---|
| **Public URL** | https://middle-correction-sing-massachusetts.trycloudflare.com *(Cloudflare quick tunnel — live while this machine is running it)* |
| **Source code** | https://github.com/ainepal555-prog/reality-strike |

Camera access requires **HTTPS** — the public URL is HTTPS, so phones can use their real cameras there. Without a camera (or on desktop), the game offers a clearly labelled **Simulation Feed (test mode)** after the consent dialog so you can still test rooms, aiming and combat rules.

> The public URL is an ephemeral Cloudflare Quick Tunnel (`trycloudflare.com`) to the Node server running on the developer's machine. It is live only while that machine, the tunnel and the server stay running — if it stops, anyone can still clone this repo and run or deploy it. To host it permanently, deploy this repo to any Node-friendly host (see [Deploying](#deploying-as-a-permanent-web-app)).
>
> To re-open a public tunnel yourself: start a second instance with `PORT=3100 HTTPS=0 PUBLIC_URL=https://<your-tunnel-host> npm start`, run `cloudflared tunnel --url http://localhost:3100`, and use the `https://…trycloudflare.com` host it prints.

---

## Features

- **Private rooms & QR invites** — 6-character room codes, QR code + share link, capacity 2–15 operators.
- **Lobby** — live roster with host badge, connection status, team selection (Red / Blue), ready toggles, host controls for mode, capacity and round length.
- **Two modes**
  - **Team Battle** — Red vs Blue; friendly fire off by default; last team standing or best survivors / score / team health when the clock expires.
  - **Free-For-All** — every operator for themselves; last one standing wins.
- **Live camera-AR match**
  - Full-screen back-camera feed with a central reticle, weapon dock (3 weapons), ammo counter, reload, health bar, match timer, alive count, scoreboard, kill feed and hit markers.
  - **On-device pose tracking** — MediaPipe Pose Landmarker runs locally (vendored WASM + model, works offline) to find bodies and build head / torso / leg hit zones.
  - **Identity Link (IFF)** — visible bodies are anonymous until linked to a room member. Only registered, consenting operators are valid targets; everyone else is drawn gray and cannot be hit. **Tap a nameplate** (or press `N`) to cycle / swap which operator a body belongs to.
  - Red / blue (or orange in FFA) target brackets, nameplates, optional hit-zone boxes and skeleton overlay.
  - Elimination overlay while the round continues, final results with podium + full scoreboard, MVP and tiebreakers.
- **Server-authoritative rules** — damage, ammo, fire rate, reloads, health, eliminations, timer, pause/resume, early end and results are all decided by the Node server over WebSockets. Clients only report `{targetId, zone, confidence}`.
- **Reconnect & session resume** — refresh the page and you're put back in your room/seat automatically (per-tab session, no account needed).
- **Works on phones on the same Wi-Fi** via an included self-signed HTTPS listener (QR links use your LAN IP), or over the public HTTPS tunnel.
- **No real weapons** — every weapon, round and impact is virtual.

### Weapons

| # | Weapon | Class | Magazine | Cycle | Reload | Head / Torso / Legs |
|---|--------|-------|----------|-------|--------|---------------------|
| 1 | **MK-7 Carbine** | Assault rifle | 30 | 0.135 s | 1.8 s | **50 / 25 / 15** |
| 2 | **Vector DMR** | Marksman rifle | 8 | 0.56 s | 2.4 s | 75 / 35 / 18 |
| 3 | **Wraith SMG** | SMG | 36 | 0.10 s | 1.6 s | 34 / 17 / 10 |

Default is the MK-7 Carbine (50 / 25 / 15). Every trigger pull consumes a round — even misses, blocked friendly-fire shots or shots at unregistered bodies.

### Scoring

- **Score** = damage dealt + **10** per headshot + **100** per elimination.
- **Team Battle tiebreakers:** survivors → team score → remaining team health.
- **Free-For-All tiebreakers:** eliminations → score → damage → join order.
- **MVP** goes to the highest score on the winning side (Team) or the winner (FFA).

---

## Controls

| Action | Touch / Mouse | Keyboard |
|---|---|---|
| Fire (auto-fire while held) | Hold **FIRE** button | Hold `Space` |
| Reload | Tap **RELOAD** | `R` |
| Switch weapon | Tap a weapon tab | `1` `2` `3` |
| Cycle a body's identity | Tap a nameplate | `N` (cycles the body under the reticle) |
| Pause / resume | Host: **PAUSE** / button in paused overlay | Host: `P` |
| Pan the arena (test mode only) | Drag the simulation feed | — |
| Close a dialog | Tap outside / × | `Esc` |

Aim by physically pointing the phone's camera so the reticle sits over a tracked person's head, torso or legs. The reticle label and colour tell you what is under it and whether it is hostile, an ally or unregistered.

---

## Privacy & safety

- **Consent first.** The match cannot start on your device until you accept the camera-tracking consent dialog. Declining leaves the room.
- **On-device processing.** Frames are analysed locally in the browser by MediaPipe. **No camera frames are recorded, uploaded or stored** — they exist only in memory for tracking and drawing.
- **Registered targets only.** A body is targetable only while linked to a player who joined the room. Unregistered people, bystanders, walls, furniture and yourself never register hits. Nameplate taps let you correct a wrong link immediately.
- **No weapons.** The game is a virtual tag-style activity. Do not play near traffic, heights or hazards, and keep your phone at arm's length instead of chasing people.
- **Minimal data.** The only data kept is the callsign you type and in-memory room state (cleared when the room empties). No accounts, no analytics, no cookies beyond local settings storage.

### About the Simulation Feed (test mode)

If the camera or tracking model cannot start, the game shows an explicit error dialog with fixes and an optional **“Use Simulation Feed (test mode)”** button. The simulation feed is a clearly watermarked synthetic arena (never the default) so you can still test room flow, aiming, weapons and server rules on devices without a camera. It is labelled in the HUD at all times.

---

## Running locally

Requirements: **Node.js 20+** (tested on Node 24) and npm.

```bash
npm install
npm start
```

- **This computer:** http://localhost:3000
- **Phones on the same Wi-Fi:** `https://<lan-ip>:3443` — printed in the terminal on startup. Accept the one-time self-signed certificate warning on each phone. The QR code / share link in the lobby uses this HTTPS address, because browsers only allow camera access on secure origins (HTTPS or localhost).
- Self-signed dev certificates are generated automatically into `certs/` (git-ignored) for your current LAN IP.
- `PORT`, `HTTPS_PORT`, `HTTPS=0` (disable the HTTPS listener), `LAN_IP`, `PUBLIC_URL` and `VERBOSE=1` can be set as environment variables.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HTTPS_PORT` | `3443` | Self-signed HTTPS port for LAN phones |
| `HTTPS` | enabled | Set `HTTPS=0` to skip the HTTPS listener (e.g. behind a TLS-terminating proxy) |
| `LAN_IP` | auto-detected | LAN address used in invite links and the certificate |
| `PUBLIC_URL` | — | Public origin (e.g. `https://play.example.com`). When set, all invite links / QR codes use it |

### Tests

```bash
npm test
```

Runs the Node test suite (`node --test`) against the server: room codes/QR/capacity/kick/host controls, Team Battle friendly fire/zone damage/ammo/reload/elimination/results/rematch, Free-For-All, pause/resume, host end, map timer, host migration, rejoin and input validation.

---

## Deploying as a permanent web app

The server is a single stateless-in-memory Node process; any host that runs Node and WebSockets works.

1. Push/import this repository to the host (Render, Railway, Fly.io, a VPS, etc.).
2. Build command: `npm ci --omit=dev` (or none). Start command: `npm start`.
3. Set `HTTPS=0` if the platform terminates TLS for you, and set `PUBLIC_URL=https://your-domain` so QR invites point at the right origin.
4. Ensure WebSockets are enabled and the port comes from `PORT`.
5. Health check: `GET /api/health`.

Sessions live in server memory, so a busy multi-instance deployment needs sticky sessions (or a single instance). Attach a persistent disk only if you later add persistence — the game itself stores nothing.

---

## Architecture

```
server/
  index.js     HTTP (:3000) + HTTPS (:3443) listeners sharing one Socket.IO server
  app.js       Express 5 app, static files, /api/health, /api/config, Socket.IO attach
  game.js      Authoritative engine: rooms, lobby, phases, weapons, combat, timers, results
  weapons.js   Single source of truth for weapon stats and limits
  cert.js      Self-signed LAN certificate generator
public/
  index.html   Home, lobby, game HUD, modals, results
  css/         base, home, lobby, game, overlays
  js/
    main.js      Boot: /api/config → AudioEngine → App
    app.js       App shell: home, rooms, reconnect/rejoin, consent, camera-error flow
    lobby.js     Lobby rendering + host controls
    game.js      GameSession: HUD, input, combat feedback, host actions, settings, results
    targeting.js IFF registry: anonymous tracks ↔ room players
    pose.js      Camera + MediaPipe Pose Landmarker (local WASM + model)
    sim.js       Simulation feed (test mode only)
    renderer.js  AR canvas renderer (nameplates, brackets, effects)
    audio.js     Synthesised WebAudio SFX + haptics
    net.js       Socket.IO wrapper with ack/timeout helpers
    ui.js        Toasts, modal system, confirm dialogs, helpers
  vendor/      Vendored MediaPipe runtime (WASM/JS) + fonts
  models/      Vendored pose_landmarker_lite.task
tests/         Node test suite
```

### Socket protocol (summary)

- Acks: `{ ok: true, ... }` or `{ ok: false, error: { code, message } }`.
- Client → server: `room:create`, `room:join`, `room:rejoin`, `room:leave`, `room:setReady`, `room:setTeam`, `room:updateSettings`, `room:kick`, `match:start`, `match:pause`, `match:resume`, `match:end`, `match:returnToLobby`, `weapon:switch`, `weapon:reload`, `combat:fire { targetId, zone, confidence }`.
- Server → client: `state:sync`, `room:kicked`, `match:started`, `match:tick`, `match:paused`, `match:resumed`, `match:ended`, `combat:shot`, `combat:reload`, `combat:reloaded`, `combat:weapon`.

### How targeting works

1. The phone camera stream is fed to MediaPipe Pose Landmarker on-device.
2. The tracker emits anonymous body tracks with head / torso / leg boxes.
3. The IFF registry links new tracks to eligible room members (alive, connected, not you) and keeps the link while visible; you can override any link by tapping the nameplate or pressing `N`.
4. When you fire, the client sends the target player id, zone and confidence of what is under the reticle. The server validates phase, liveness, weapon cooldown, ammo/reload state, confidence (≥ 0.45), friendly fire, target validity and zone, then applies damage and broadcasts `combat:shot`. Ammo is always consumed by the server.

---

## Troubleshooting

- **“Secure connection required” / camera missing on a phone** — you opened a plain `http://` LAN address. Use the `https://<lan-ip>:3443` link (accept the certificate warning) or the public HTTPS URL.
- **“Camera permission denied”** — allow Camera for the site in the browser's site settings, close other apps using the camera, then tap **Try again**.
- **No HTTPS on a phone?** — make sure the phone is on the same Wi-Fi and that your network allows device-to-device traffic; otherwise use the public URL.
- **Want to try without a camera?** — accept the consent dialog; when the camera fails, choose **Use Simulation Feed (test mode)**.

## License

MIT
