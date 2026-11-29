# webrato deploy

The kit at `~/worlds-kit` is a clone of this repo. `.env`, `data/` and `pgdata/` live at its root and are never committed.

```bash
cd ~/worlds-kit && git pull
docker compose -f deploy/webrato/compose.yml up -d --build
```

Before a deploy that changes the schema, back up: `docker exec worlds-kit-postgres-1 pg_dump -U world world > ~/worlds-backups/$(date +%F).sql` and tag the running image (`docker tag worlds-kit-worlds worlds:pre-<change>`). Rolling back is `docker tag worlds:pre-<change> worlds-kit-worlds && docker compose -f deploy/webrato/compose.yml up -d --no-build`.

The container runs as root because `data/` on the host is root-owned. Switching to the repo `Dockerfile` (`USER bun`) needs a one-time `chown -R 1000:1000 data`.
