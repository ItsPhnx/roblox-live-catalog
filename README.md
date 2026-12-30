# roblox-live-catalog

Converter worker for the Roblox live movie catalog.

- `converter/action_convert.js` — resolves a movie through the 4khdhub → HubCloud → TBOX chain, encodes
  MPEG-1 1088×608 @ 24 fps 10 s chunks (`chunk_XXXXX.m1v`) plus V4A1 audio chunks (`audio_XXXXX.v4a`),
  uploads them as assets of GitHub Releases `live-<gameId>-v` and `live-<gameId>-a`, and reports
  progress to the Cloudflare Worker control plane.
- Triggered by `workflow_dispatch` from the Worker's `/movie/:id/watch` and `/live/:id/manifest.json`.
- Releases are ephemeral: the Worker's cron sweeper deletes `live-<id>-v` / `live-<id>-a` once a movie
  has not been watched for `IDLE_TTL_SEC` (default 300 s).

Required repository configuration:
- variable `HUB_URL` — Worker base URL
- secret `INTERNAL_KEY` — shared key for `/internal/*` routes

## cloudflare/

Copy of the Cloudflare Worker control plane (`worker.js`, D1 `schema.sql`, `wrangler.toml`,
REST deploy/seed scripts). Routes: `/health`, `/search` (D1 + Cinemeta fallback),
`/movie/:id/watch|status`, `/live/:id/manifest.json`, `/live/:id/chunk_N.m1v`,
`/live/:id/audio_N.v4a` (proxies GitHub Release asset bytes), internal `/internal/{progress,job,resolve,sweep,probe}`.
