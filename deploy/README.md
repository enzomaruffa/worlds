# Deploy / self-host

Worlds is **one container** (the Bun server) plus a database. The server multiplexes
everything by `Host`: each site's static files, the homepage, `/worlds.js`, the `/api/v1`
platform, and the `/mcp` agent endpoint.

The database is **Postgres** by default and **SQLite** with `WORLDS_DB=sqlite` — the
whole platform then runs off one file under `WORLDS_DATA_DIR`, with no server to
operate. The same e2e suite runs against both. SQLite expects a single writer, which is
already the shape of a worlds deployment (the realtime change feed is in-process), so
it's the right pick for a self-host or a single-pod install; reach for Postgres when you
need managed backups, or before scaling past one instance.

**SQLite on an ephemeral disk.** Set `WORLDS_S3_BUCKET` alongside `WORLDS_DB=sqlite` and
the database gets its durability from the same bucket as sites and uploads: restored on
boot, snapshotted (`VACUUM INTO`, so the copy is consistent) every
`WORLDS_DB_SNAPSHOT_SECONDS` and again on `SIGTERM`. A graceful stop loses nothing; a
hard crash loses at most one snapshot interval. No volume required — which is the point
if your platform team would rather not hand out one.

## Fastest path (Docker Compose)

```sh
cp .env.example .env     # fill in the auth + AI keys (below)
docker compose up        # builds the server, starts Postgres, seeds the universe
```

The server listens on `:8420`. Put it behind a reverse proxy that terminates TLS and
forwards `*.<your-domain>` and `<your-domain>` to it.

## What you need for a real deploy

1. **Wildcard DNS + TLS** for `*.<your-domain>` and `<your-domain>` — every site gets its
   own subdomain (`<site>.<your-domain>`), the bare domain serves the homepage. Point both
   at your reverse proxy (Caddy/nginx/Traefik/Cloudflare) and set `WORLDS_BASE_DOMAIN`.
   No wildcard cert available? `WORLDS_ROUTING=path` puts every site on one origin at
   `<your-domain>/app/<site>/` instead, which needs only a single-host cert.
2. **A Google OAuth client** (https://console.cloud.google.com/apis/credentials):
   redirect URI `https://<your-domain>/auth/callback`. Set `GOOGLE_CLIENT_ID` /
   `GOOGLE_CLIENT_SECRET`, and `WORLDS_PUBLIC_ORIGIN=https://<your-domain>` so sign-in always
   happens on the base domain (the session cookie is scoped to `.<your-domain>`).
3. **A session secret**: `WORLDS_SESSION_SECRET=$(openssl rand -hex 32)`.
4. (Optional) **`GEMINI_API_KEY`** for `worlds.ai`, **`SLACK_BOT_TOKEN`** for `worlds.notify`.
5. (Optional) restrict sign-in with `WORLDS_ALLOWED_DOMAINS` / `WORLDS_ALLOWED_EMAILS`.

A reverse proxy must forward WebSocket upgrades (`/api/v1/socket`) for realtime to work.

## Environment

| Var | Meaning |
|---|---|
| `WORLDS_BASE_DOMAIN` | wildcard base, e.g. `world.example.com`. `<site>.<base>` → that site; bare base → homepage. |
| `WORLDS_ROUTING` | `subdomain` (default) or `path` — one origin, sites at `<base>/app/<site>/`, no wildcard DNS/cert. |
| `WORLDS_PUBLIC_ORIGIN` | external origin for the OAuth redirect, e.g. `https://world.example.com`. |
| `WORLDS_AUTH` | `google` (built-in sign-in, default) or `gateway` (trust a verified-email header from an upstream proxy). |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth client (google mode). |
| `WORLDS_ALLOWED_DOMAINS` / `WORLDS_ALLOWED_EMAILS` | comma-separated allowlist; empty = any Google account. |
| `WORLDS_DEPLOYERS` | comma-separated emails allowed to deploy or delete sites; empty = anyone signed in. |
| `WORLDS_OPEN_SITES` | comma-separated site names whose owner may set them `public`. New sites start `restricted` (owner, contributors and shares only); see `docs/quickstart.md` "Who can see a site". |
| `WORLDS_OPEN_HOST` | the open origin's hostname, e.g. `static.example.com`. Requests for it serve only `public` sites at `/sites/<site>/…`, to anyone, with no sign-in; everything else there is a 404. Unset = no open origin. Must differ from `WORLDS_BASE_DOMAIN`. |
| `WORLDS_OPEN_REDIRECTS` | `old/path=site,…`: on the open origin, `/sites/old/path/…` answers 301 to `/sites/site/…`, for sites that moved from a nested path. |
| `WORLDS_OPEN_ORIGIN` | the open origin's external URL, e.g. `https://static.example.com` (default `https://<WORLDS_OPEN_HOST>`). |
| `WORLDS_OPEN_ACCESS_TEAM` | Cloudflare Access team domain, e.g. `team.cloudflareaccess.com`. With `WORLDS_OPEN_ACCESS_AUD`, turns on optional sign-in for public sites through an Access application on `<WORLDS_OPEN_HOST>/auth/login` only; see `docs/sdk.md` "Signing in on the open origin". Needs `WORLDS_SESSION_SECRET`. |
| `WORLDS_OPEN_ACCESS_AUD` | that Access application's AUD tag (hex). Set both or neither. |
| `WORLDS_OWNER_BACKFILL` | `handle:email,…` — at boot, gives sites created by `handle` with no owner email that owner (never replaces one). |
| `WORLDS_OWNER_BACKFILL_DOMAIN` | an email domain, e.g. `example.com`, for an instance where everyone signs in on one domain. At boot, after `WORLDS_OWNER_BACKFILL`, gives every site still without an owner email `<creator>@<domain>`, when the creator is a plain email local part. Never replaces an owner. |
| `WORLDS_DEFAULT_VISIBILITY` | `restricted` (default) or `members`: what a newly deployed site starts as. `members` lets the whole sign-in boundary see new sites, for a team install. |
| `WORLDS_PUBLIC_SITES` | `on` (default) or `off`. `off` means nothing is served to a request without an identity: `public` visibility is refused, writer tokens can't be created, and in gateway mode a request without the proxy's email header gets a 401. Boot fails if `WORLDS_OPEN_HOST` or `WORLDS_OPEN_SITES` is also set. |
| `WORLDS_SESSION_SECRET` | HMAC key for the session cookie — set a long random value. |
| `WORLDS_DB` | `postgres` (default) or `sqlite` — one file, no database server to run. |
| `DATABASE_URL` | Postgres DSN, or the SQLite file path (default `<WORLDS_DATA_DIR>/worlds.sqlite`). |
| `WORLDS_DB_SNAPSHOT_SECONDS` | sqlite + S3 only: snapshot cadence, and so the crash-loss window (default 60). |
| `WORLDS_DATA_DIR` | site + upload storage root (mount a volume; default `./data`). |
| `GEMINI_API_KEY` | server-side key for `worlds.ai` (optional). |
| `SLACK_BOT_TOKEN` | bot token for `worlds.notify.slack` (optional). |
| `WORLDS_SEED` | `1` seeds the universe as the first world on boot (default); `0` skips. |
| `WORLDS_CHROME` | path to a Chrome/Chromium binary to enable screenshot thumbnails. |
| `WORLDS_DEV` | `1` stubs identity as `dev@localhost` (local dev only — no real auth). |
| `WORLDS_FORWARD_SITE` | serve one site at unrecognized hosts (forward a single site over a non-wildcard tunnel). |

## Behind an existing auth proxy

If you already terminate auth at the edge (oauth2-proxy, Identity-Aware Proxy, Cloudflare
Access), set `WORLDS_AUTH=gateway` and have the proxy inject the verified email as
`X-Auth-Request-Email` (or `Cf-Access-Authenticated-User-Email`). Worlds trusts that header
and skips its own sign-in. The proxy must protect every host, including `*.<your-domain>`.

## API tokens

Shell access to the container is the root of trust: `bun server/admin.ts token create-owner --email <e> --label <l> [--expires-days N]` prints an owner token once (`token list --email <e>` and `token revoke <id>` manage them). See [docs/limits.md](../docs/limits.md#api-tokens).

## Storage & scaling

Sites and uploads live under `WORLDS_DATA_DIR` via a `BlobStore` abstraction (local
filesystem by default). Set `WORLDS_S3_BUCKET` (+ `WORLDS_S3_REGION` / `WORLDS_S3_ENDPOINT`,
AWS creds via the standard `AWS_*` env) to store deploys + uploads in S3 (or any
S3-compatible store like R2/MinIO) — reads fall through to the local bundle, so the
shipped apps (the universe) stay local while user sites persist remotely. The realtime
change-feed is in-process today (single instance); fan out via Postgres `LISTEN/NOTIFY`
before scaling out.
