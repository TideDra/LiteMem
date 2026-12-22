# Rebuild the LiteMem previews

Run this script from the repository root with Node.js 26 and FFmpeg on your PATH.
It reads React and React DOM from the installed DSH Web package. If DSH is outside
the global npm directory, set `DSH_ROOT` to its package folder. The checked-in images
use DSH 0.2.3-alpha.4, Chromium and the Inter font.

```sh
tools=$(mktemp -d)
npm install --prefix "$tools" playwright-core@1.62.1
"$tools/node_modules/.bin/playwright-core" install chromium
NODE_PATH="$tools/node_modules" node scripts/demo/render.mjs
```

The script renders the actual `adapters/dsh/client.js` and
`adapters/dsh-manager/client.js` components in an isolated browser with network
access blocked. The chat shell and four-step timeline are illustrative. The
conversation, memory records, model activity and API responses are fixtures in
`fixtures.js`. The script never connects to a running DSH profile or memory store.
It overwrites `docs/images/turn.png`, `manager.png` and `watcher.gif`.
