# Tilt

Which game to watch right now, and where. Live at https://tilt.danlatzke.com

| File | What it is |
|---|---|
| `index.html` | The whole app. Favorites, ratings and channels are set near the top. |
| `sw.js`, `manifest.webmanifest` | Home Screen app and notifications |
| `icon*.png`, `icon.svg`, `apple-touch-icon.png` | The TILT logo |
| `worker-src.js`, `build.mjs` | The Cloudflare side: hosting, game alerts, Charlotte TV lineup |
| `worker.js` | Built from the two above with `node build.mjs`. Don't edit by hand. |

Changes to the app files go live by themselves within about 10 minutes of being saved here.
Changes to `worker.js` need to be deployed to Cloudflare.
