# Gol Pusula — isolated Flashscore fallback service

This is a separately deployed, authenticated test service. It is not imported
by the production Node backend unless a later, separately reviewed change
enables it.

## Security

- `SCRAPER_API_KEY` is required at startup and must be at least 32 characters.
- Every data endpoint requires `Authorization: Bearer <SCRAPER_API_KEY>`.
- Only `/` and `/health` health probes are unauthenticated.
- The Render Blueprint generates the secret; do not commit it or paste it into Git.
- Keep this service separate from the public Node API. Restrict access further
  to Render private networking before production use.

## Endpoints used by the Node adapter

- `GET /matches/live?sport=football`
- `GET /matches/live-updates?sport=football`
- `GET /matches/statistics?match=<flashscore-id>`
- `GET /matches/summary?match=<flashscore-id>`

The adapter deliberately marks all returned matches as backup-only and does
not produce prediction markets. Missing fields remain null.

## Upstream

The service installs the upstream project at pinned commit
`31a24f64bc7d5a63d5bbd84e32167f2377924237`. Its MIT license is included in
the image as `/app/UPSTREAM-LICENSE`. This license covers the software, not
Flashscore's underlying data, trademarks, or terms of service. Confirm data
use rights before any public/commercial production use.
