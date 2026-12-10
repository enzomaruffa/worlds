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
| Writer token writes (open origin) | 600 / token / minute (operator override: `WORLDS_OPEN_TOKEN_WRITES_PER_MIN`) |
| Visitor creates (open origin) | `per_ip_per_hour` per collection per address (default 20); 120 / address / hour across all sites (operator override: `WORLDS_OPEN_ANON_WRITES_PER_IP_PER_HOUR`); 2000 / site / hour (operator override: `WORLDS_OPEN_ANON_WRITES_PER_SITE_PER_HOUR`) |
| Visitor documents (open origin) | `max_bytes` default 4096, `max_docs` default 10,000; without `fields`, 4 levels deep and 32 keys |
| Asset size | 1GB (operator override: `WORLDS_ASSET_MAX_BYTES`) |
| Assets per site | 4GB (operator override: `WORLDS_ASSETS_PER_SITE_BYTES`) |

## Request bodies

No upload is ever a form (`multipart/form-data` or urlencoded): Cloudflare's WAF scores form bodies and refuses ones that carry real HTML. `POST /api/v1/deploy` takes the raw tar.gz (`application/gzip`, `?site=`), `POST /api/v1/deploy-folder` and the MCP `deploy_site` take JSON (`{site, files: {path: text | {"base64": "…"}}}`), and `worlds.uploads.put` sends the file itself with `?name=`. Base64 adds a third, so a browser drag-and-drop through Cloudflare tops out near 75MB; use `worlds deploy` for bigger bundles.

## Large files (assets)

A deploy bundle tops out at 100MB, and Cloudflare refuses a request body much bigger than that anyway. Files up to 1GB (a modpack zip, a game build) go up as assets instead:

```sh
worlds assets push mysite Gearhive-client.zip --prefix play/   # → /play/Gearhive-client.zip
worlds assets ls mysite
worlds assets rm mysite play/Gearhive-client.zip
```

- An asset is served at its path on the site, with the same caching and `Range` support as a bundled file. When the bundle has a file at the same path, the bundle wins.
- Assets survive redeploys. Deleting the site deletes them.
- The CLI sends 64MB chunks and picks up where it stopped if the connection drops or you run it again. A file whose SHA-256 matches what is already there is skipped.
- Only the site owner can push, list or remove assets, and only with an owner token (`worlds login --token`). A browser session cannot.
- Paths are up to 8 segments of letters, digits, `_`, `.`, `-` and spaces, at most 512 characters. No segment may start with `.`.

Under the CLI: `POST /api/v1/assets/<site>` with `{path, size, sha256}` returns `{exists: true}` or `{upload_id, offset}`. Each `PATCH /api/v1/assets/uploads/<id>` sends up to 64MB as `application/offset+octet-stream` with an `Upload-Offset` header (a wrong offset is `409` with the current `offset`). `HEAD` on the same URL returns `Upload-Offset`, and `POST …/<id>/complete` checks the SHA-256 and publishes the file. An unfinished upload nobody touches for 24 hours is dropped.

## The forever-compat contract

`/api/v1` is frozen: endpoints, fields and error codes are never removed, renamed or retyped.
New stuff is always additive. `/worlds.js` is an evergreen alias; `/v1/worlds.js` never changes.
Errors are always `{error: {code, message, retry_after?}}` from a fixed registry.
Your site will work in five years without a rebuild. That's the whole deal.

## API tokens

Scripts and the CLI can act without a browser cookie by sending `Authorization: Bearer wt_…`. A request with a bearer is judged on the token alone: a bad, revoked or expired token is `401 unauthorized`, even when a valid cookie rides along.

- **Owner tokens** act as one person, like a signed-in session. Only an operator with shell access mints them (`bun server/admin.ts token create-owner --email <e> --label <l>`). Save one with `worlds login --token <wt_…>`.
- **Writer tokens** are scoped to one site, a list of collections and a list of ops (`read`, `create`, `upsert`, `patch`, `delete`). They never act as a person, so `/api/v1/me`, deploys and `worlds.db` refuse them with `401`. Create one for a site you own with `worlds token create --site <s> --collections a,b --ops create,upsert`.
- **Admin actions** (`/api/v1/admin/tokens`: list, create a writer, revoke) need an owner token. A cookie session gets `403 forbidden`, so a site's own JavaScript can never call them.

A token is shown once, when it is created. The server keeps only its SHA-256.

## Caching

Everything a site serves is `private`, so only the viewer's browser caches it, never a shared proxy.
Site HTML is `no-cache` and site code (`.js`, `.css`, `.json`, …) is `no-store`, so an overwrite-deploy shows up on the next refresh.
Media gets `max-age=3600` (`max-age=86400` under `/vendor/`) and uploads get `max-age=60`.
Files and uploads answer `Range` requests, so a big download can be resumed. `db`/`me`/`ai` responses are never cached.
