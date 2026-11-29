# Limits & guarantees

Quotas are floors — they can go up, never down for existing behavior.

| Thing | Limit |
|---|---|
| Document size | 256KB |
| Collections per site | 50 |
| Documents per collection | 50,000 |
| Upload size | 25MB |
| Uploads per site | 1GB |
| AI completions | 200 / user / day |
| AI images | 50 / user / day |
| AI prompt size | 200,000 characters |
| Slack notifies | 50 / user / day |
| Connector calls | 100 / user / day, 200 / site / hour |
| Connector arguments | 64KB |
| WS payload | 16KB |
| Document update (`worlds.doc`) | 512KB |
| Document state | 4MB before a rotation is asked for; 8MB hard ceiling |
| Documents per site | 200 (operator override: `WORLDS_DOCS_PER_SITE`) |
| Deploy bundle | 100MB, 2000 files |
| Deploys per site | 60 / hour |

## The forever-compat contract

`/api/v1` is frozen: endpoints, fields and error codes are never removed, renamed or retyped.
New stuff is always additive. `/worlds.js` is an evergreen alias; `/v1/worlds.js` never changes.
Errors are always `{error: {code, message, retry_after?}}` from a fixed registry.
Your site will work in five years without a rebuild. That's the whole deal.

## Caching

Everything a site serves is `private`, so only the viewer's browser caches it, never a shared proxy.
Site HTML is `no-cache` and site code (`.js`, `.css`, `.json`, …) is `no-store`, so an overwrite-deploy shows up on the next refresh.
Media gets `max-age=3600` (`max-age=86400` under `/vendor/`) and uploads get `max-age=60`.
Files and uploads answer `Range` requests, so a big download can be resumed. `db`/`me`/`ai` responses are never cached.
