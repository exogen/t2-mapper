<h1><img valign="middle" src="./public/icon-192.png" alt="" width="48" /> MapGenius&trade;</h1>

## Tribes 2 in your web browser.

![Screenshot of demo playback](./screenshot-demo.png "Demo playback on TWL-Harvester")

👉 **[Open the app!](https://play.tribes2.online/)**

MapGenius renders Tribes 2 the way the game does, straight from the original game files. Built with Three.js and React.

## Features

- **Maps** – Fly around every stock and community mission, including generated
  tours of their features.
- **Demos** – Play `.rec` recordings: drop in a file, pick a published demo,
  or open one from other sources like TribesForever.
- **Live games** – Browse servers and spectate live matches from the browser.
- **Follow the action** – Follow any player or flag in third or first person,
  save quick cams, check the score screen, or let CastGenius automatically
  choose shots. Some demos come with commentary.
- **Recording** – Watched servers are recorded and published as demos.
- **Discord login** – Sign in with your Discord account to upload demos and
  create clips.

## Controls

Click the view to capture the mouse; <kbd>Esc</kbd> releases it.

Press `?` in the app to view keyboard and mouse shortcuts.

### Server admin chat commands

Admins on a server MapGenius is watching can control it from global chat,
for example `@MapGenius: -rec +watch`:

| Command             | Action                                      |
| ------------------- | ------------------------------------------- |
| `+rec` / `-rec`     | Keep / discard the demo when the match ends |
| `+watch` / `-watch` | Allow / disallow live watchers              |
| `status`            | Report both settings and pending votes      |

Settings reset when the map changes.

## How it works

The app loads the real Tribes 2 assets – DTS shapes, DIF interiors, terrain,
textures, sounds and mission files – directly from the game's extracted VL2
archives in `docs/base`. Some assets also have optional format conversions
that compress better or load more efficiently on the GPU.

Rendering, animation and game behavior are checked against the Tribes 2
executable. Missions and their scripts run through a TorqueScript transpiler
and runtime. Demos and live games share a playback engine that decodes the
game's network stream.

Browsers can't talk to game servers over UDP, so a Node relay server
(`relay/`) does it for them: it queries the master server, authenticates
with a TribesNext account, and relays live games over WebSockets to any
number of viewers. The relay also records the games it watches, publishes
the demos with seek checkpoints, and imports TribesForever demos.

## Development

```console
npm install
npm start           # app dev server
npm run relay:dev   # relay (run `npm run login` first for TribesNext credentials)
npm run typecheck
npm test
```

Relay settings are documented in `.env.example`.
