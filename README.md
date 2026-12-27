# Krikbuzz Live

A self-hosted T20 cricket simulator with real-time WebSocket ball-by-ball updates, multi-match support, and a responsive browser UI.

## Features

- **Live WebSocket Updates:** Broadcasts ball-by-ball commentary and match state changes in real time.
- **Multi-Match Simulation:** Manage and run multiple T20 matches independently.
- **T20 Rule Controls:** 11-player XIs, team swapping, and bowler locking.
- **Responsive UI:** Tabbed navigation with live score views and chat.
- **Persistent Runtime Store:** Saves local runtime state to `data/store.json` (excluded from Git).

## Project Structure

```text
Krikbuzz-live/
├── data/           # Runtime storage (gitignored)
├── public/
│   ├── app.js
│   ├── index.html
│   └── styles.css
├── src/
│   ├── server.js
│   └── store.js
├── .gitignore
├── package.json
└── README.md