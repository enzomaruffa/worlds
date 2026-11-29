import { SQL } from "bun";
import { join, isAbsolute } from "node:path";
import { config, SEED_CREATOR } from "./config";
import { WorldsError } from "./errors";
import { openSqlite } from "./sqlite";
import { restoreSqlite, startSqliteSnapshots } from "./dbsnapshot";
import { hoursAgo, isSqlite, jsonArg, jsonParam, LAST_EVENT_SEQ, NOW } from "./dialect";

// sqlite: DATABASE_URL is a path (default: a file under WORLDS_DATA_DIR, so it rides
// the same volume as sites and uploads). postgres: a DSN.
function sqliteFile(): string {
  const url = process.env.DATABASE_URL ?? "";
  // A server DSN left in the environment isn't a file path — WORLDS_DB=sqlite wins, and
  // the default location wins with it, rather than trying to open "postgres://…".
  const raw = /^[a-z+]+:\/\//.test(url) && !/^(sqlite|file):/.test(url) ? "" : url.replace(/^(sqlite|file):(\/\/)?/, "");
  if (!raw) return join(config.dataDir, "worlds.sqlite");
  return isAbsolute(raw) ? raw : join(config.dataDir, raw);
}

const SQLITE_FILE = isSqlite ? sqliteFile() : "";

// Before the file is opened, not after: with an ephemeral disk the snapshot in S3 is the
// database, and opening first would create an empty one that then wins.
if (isSqlite) await restoreSqlite(SQLITE_FILE);

export const sql: any = isSqlite
  ? openSqlite(SQLITE_FILE)
  : new SQL(config.databaseUrl, { max: 10 });

let ready = false;

export function dbReady(): boolean {
  return ready;
}

export function requireDb(): void {
  if (!ready) throw new WorldsError("maintenance", "database unavailable — run `bun run db:up`");
}

// Work that needs a live db at boot but must also run if the db only shows up later
// (installed before postgres, or postgres bounced). Hooks must be idempotent — they
// run again on every reconnect.
const readyHooks = new Set<() => unknown>();

export function onDbReady(fn: () => unknown): void {
  readyHooks.add(fn);
}

export async function initDb(): Promise<void> {
  try {
    if (isSqlite) await migrateSqlite();
    else await migratePostgres();
    await backfillOwnerEmails(config.ownerBackfill);
    if (config.ownerBackfillDomain) await backfillOwnerDomain(config.ownerBackfillDomain);
    // A public site with no recorded exposure counts as exposed from now on.
    await sql.unsafe(`UPDATE sites SET exposed_from_seq = ${LAST_EVENT_SEQ} WHERE visibility = 'public' AND exposed_from_seq IS NULL`);
    ready = true;
    console.log("db: ready");
    if (isSqlite) startSqliteSnapshots(sql, SQLITE_FILE);
    startPrune();
    for (const fn of readyHooks) void Promise.resolve(fn()).catch(() => {});
  } catch (e) {
    ready = false;
    console.warn(`db: unavailable (${(e as Error).message}) — db-backed APIs will 503; reconnecting…`);
  } finally {
    startMonitor();   // self-heal across postgres restarts (and boot-before-postgres)
  }
}

async function migratePostgres(): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS sites (
      name        text PRIMARY KEY,
      description text NOT NULL DEFAULT '',
      creator     text NOT NULL,
      contributors jsonb NOT NULL DEFAULT '[]',
      spa_fallback boolean NOT NULL DEFAULT false,
      status      text NOT NULL DEFAULT 'live',
      visits      bigint NOT NULL DEFAULT 0,
      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now()
    )`;
  await sql`ALTER TABLE sites ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'misc'`;
  // Universe layout: embedding-derived [x,y,z] (similar sites cluster), set async post-deploy.
  await sql`ALTER TABLE sites ADD COLUMN IF NOT EXISTS embed_pos jsonb`;
  await sql`ALTER TABLE sites ADD COLUMN IF NOT EXISTS screenshot text`;
  // Per-site document schemas from `.world.json` (see policies.ts).
  await sql`ALTER TABLE sites ADD COLUMN IF NOT EXISTS policies jsonb NOT NULL DEFAULT '{}'`;
  await sql`ALTER TABLE sites ADD COLUMN IF NOT EXISTS tags jsonb NOT NULL DEFAULT '[]'`;
  // How the card picture is made: screenshot | ai | none | a path in the bundle.
  await sql`ALTER TABLE sites ADD COLUMN IF NOT EXISTS thumbnail text NOT NULL DEFAULT 'screenshot'`;
  await sql`ALTER TABLE sites ADD COLUMN IF NOT EXISTS owner_email text`;
  await sql`ALTER TABLE sites ADD COLUMN IF NOT EXISTS contributor_emails jsonb NOT NULL DEFAULT '[]'`;
  await sql`ALTER TABLE sites ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'members'`;
  // The last event seq written before the open origin could read this site's collections.
  await sql`ALTER TABLE sites ADD COLUMN IF NOT EXISTS exposed_from_seq bigint`;
  await sql`
    CREATE TABLE IF NOT EXISTS site_shares (
      site       text NOT NULL,
      email      text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (site, email)
    )`;
  await sql`
    CREATE TABLE IF NOT EXISTS deploys (
      deploy_id  text PRIMARY KEY,
      site       text NOT NULL,
      by_handle  text NOT NULL,
      by_name    text NOT NULL,
      files      int NOT NULL,
      bytes      bigint NOT NULL,
      at         timestamptz NOT NULL DEFAULT now()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS deploys_site ON deploys (site, at DESC)`;
  // User profiles: canonical (email local-part) is the immutable identity key;
  // handle is the mutable, unique display/URL alias (defaults to canonical).
  await sql`
    CREATE TABLE IF NOT EXISTS profiles (
      canonical   text PRIMARY KEY,
      handle      text UNIQUE NOT NULL,
      name        text,
      avatar      text,
      updated_at  timestamptz NOT NULL DEFAULT now()
    )`;
  await sql`
    CREATE TABLE IF NOT EXISTS documents (
      n           bigserial,
      site        text NOT NULL,
      collection  text NOT NULL,
      id          text NOT NULL,
      data        jsonb NOT NULL,
      created_by  text NOT NULL,
      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (site, collection, id)
    )`;
  // Internal monotone sequence for keyset cursors (never exposed; timestamps
  // lose microseconds round-tripping through JS Dates).
  await sql`ALTER TABLE documents ADD COLUMN IF NOT EXISTS n bigserial`;
  await sql`CREATE INDEX IF NOT EXISTS documents_n ON documents (site, collection, n)`;
  await sql`
    CREATE TABLE IF NOT EXISTS events (
      seq        bigserial PRIMARY KEY,
      site       text NOT NULL,
      collection text NOT NULL,
      type       text NOT NULL,
      doc        jsonb NOT NULL,
      at         timestamptz NOT NULL DEFAULT now()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS events_scope ON events (site, collection, seq)`;
  // Every call made with the platform's own credential. The identity is the session's,
  // which is not forgeable; the site is whatever the caller claimed. Keyed on the person
  // for that reason.
  await sql`
    CREATE TABLE IF NOT EXISTS connector_calls (
      id         text PRIMARY KEY,
      connector  text NOT NULL,
      tool       text NOT NULL,
      site       text NOT NULL,
      by_handle  text NOT NULL,
      by_email   text NOT NULL,
      args       jsonb NOT NULL,
      outcome    text NOT NULL DEFAULT 'pending',
      detail     text,
      ms         int,
      at         timestamptz NOT NULL DEFAULT now()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS connector_calls_at ON connector_calls (at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS connector_calls_who ON connector_calls (by_handle, at DESC)`;
  // API tokens (tokens.ts). Only the SHA-256 of the secret is kept.
  await sql`
    CREATE TABLE IF NOT EXISTS tokens (
      id           text PRIMARY KEY,
      secret_hash  text NOT NULL,
      kind         text NOT NULL,
      owner_email  text NOT NULL,
      label        text NOT NULL,
      site         text,
      collections  jsonb NOT NULL DEFAULT '[]',
      ops          jsonb NOT NULL DEFAULT '[]',
      created_at   timestamptz NOT NULL DEFAULT now(),
      expires_at   timestamptz,
      revoked_at   timestamptz,
      last_used_at timestamptz
    )`;
  await sql`CREATE INDEX IF NOT EXISTS tokens_owner ON tokens (owner_email, created_at DESC)`;
  // Large files a site serves beside its bundle (assets.ts); the bytes live in the BlobStore.
  await sql`
    CREATE TABLE IF NOT EXISTS assets (
      site       text NOT NULL,
      path       text NOT NULL,
      size       bigint NOT NULL,
      sha256     text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (site, path)
    )`;
  // Collaborative documents (docs.ts): one snapshot per doc plus the log of committed
  // updates since it, per epoch.
  await sql`
    CREATE TABLE IF NOT EXISTS docs (
      site         text NOT NULL,
      name         text NOT NULL,
      epoch        int NOT NULL DEFAULT 1,
      snapshot     bytea NOT NULL,
      snapshot_seq bigint NOT NULL DEFAULT 0,
      bytes        int NOT NULL DEFAULT 0,
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (site, name)
    )`;
  await sql`
    CREATE TABLE IF NOT EXISTS doc_updates (
      site   text NOT NULL,
      name   text NOT NULL,
      epoch  int NOT NULL,
      seq    bigint NOT NULL,
      "update" bytea NOT NULL,
      by     text NOT NULL,
      at     timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (site, name, epoch, seq)
    )`;
}

// Same shape, SQLite spelling: JSON lives in TEXT, timestamps are ISO-8601 strings
// with milliseconds, and the monotone cursor columns are AUTOINCREMENT primary keys
// (plain rowids get reused after a delete, which would rewind a live cursor).
async function migrateSqlite(): Promise<void> {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS sites (
      name         TEXT PRIMARY KEY,
      description  TEXT NOT NULL DEFAULT '',
      creator      TEXT NOT NULL,
      contributors TEXT NOT NULL DEFAULT '[]',
      spa_fallback INTEGER NOT NULL DEFAULT 0,
      status       TEXT NOT NULL DEFAULT 'live',
      visits       INTEGER NOT NULL DEFAULT 0,
      category     TEXT NOT NULL DEFAULT 'misc',
      embed_pos    TEXT,
      screenshot   TEXT,
      policies     TEXT NOT NULL DEFAULT '{}',
      created_at   TEXT NOT NULL DEFAULT (${NOW}),
      updated_at   TEXT NOT NULL DEFAULT (${NOW})
    )`);
  await addSqliteColumn("sites", "policies", "TEXT NOT NULL DEFAULT '{}'");
  await addSqliteColumn("sites", "tags", "TEXT NOT NULL DEFAULT '[]'");
  await addSqliteColumn("sites", "thumbnail", "TEXT NOT NULL DEFAULT 'screenshot'");
  await addSqliteColumn("sites", "owner_email", "TEXT");
  await addSqliteColumn("sites", "contributor_emails", "TEXT NOT NULL DEFAULT '[]'");
  await addSqliteColumn("sites", "visibility", "TEXT NOT NULL DEFAULT 'members'");
  await addSqliteColumn("sites", "exposed_from_seq", "INTEGER");
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS site_shares (
      site       TEXT NOT NULL,
      email      TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (${NOW}),
      PRIMARY KEY (site, email)
    )`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS deploys (
      deploy_id TEXT PRIMARY KEY,
      site      TEXT NOT NULL,
      by_handle TEXT NOT NULL,
      by_name   TEXT NOT NULL,
      files     INTEGER NOT NULL,
      bytes     INTEGER NOT NULL,
      at        TEXT NOT NULL DEFAULT (${NOW})
    )`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS deploys_site ON deploys (site, at DESC)`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS profiles (
      canonical  TEXT PRIMARY KEY,
      handle     TEXT UNIQUE NOT NULL,
      name       TEXT,
      avatar     TEXT,
      updated_at TEXT NOT NULL DEFAULT (${NOW})
    )`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS documents (
      n          INTEGER PRIMARY KEY AUTOINCREMENT,
      site       TEXT NOT NULL,
      collection TEXT NOT NULL,
      id         TEXT NOT NULL,
      data       TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (${NOW}),
      updated_at TEXT NOT NULL DEFAULT (${NOW}),
      UNIQUE (site, collection, id)
    )`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS documents_n ON documents (site, collection, n)`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS events (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      site       TEXT NOT NULL,
      collection TEXT NOT NULL,
      type       TEXT NOT NULL,
      doc        TEXT NOT NULL,
      at         TEXT NOT NULL DEFAULT (${NOW})
    )`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS events_scope ON events (site, collection, seq)`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS connector_calls (
      id         TEXT PRIMARY KEY,
      connector  TEXT NOT NULL,
      tool       TEXT NOT NULL,
      site       TEXT NOT NULL,
      by_handle  TEXT NOT NULL,
      by_email   TEXT NOT NULL,
      args       TEXT NOT NULL,
      outcome    TEXT NOT NULL DEFAULT 'pending',
      detail     TEXT,
      ms         INTEGER,
      at         TEXT NOT NULL DEFAULT (${NOW})
    )`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS connector_calls_at ON connector_calls (at DESC)`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS connector_calls_who ON connector_calls (by_handle, at DESC)`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS tokens (
      id           TEXT PRIMARY KEY,
      secret_hash  TEXT NOT NULL,
      kind         TEXT NOT NULL,
      owner_email  TEXT NOT NULL,
      label        TEXT NOT NULL,
      site         TEXT,
      collections  TEXT NOT NULL DEFAULT '[]',
      ops          TEXT NOT NULL DEFAULT '[]',
      created_at   TEXT NOT NULL DEFAULT (${NOW}),
      expires_at   TEXT,
      revoked_at   TEXT,
      last_used_at TEXT
    )`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS tokens_owner ON tokens (owner_email, created_at DESC)`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS assets (
      site       TEXT NOT NULL,
      path       TEXT NOT NULL,
      size       INTEGER NOT NULL,
      sha256     TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (${NOW}),
      PRIMARY KEY (site, path)
    )`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS docs (
      site         TEXT NOT NULL,
      name         TEXT NOT NULL,
      epoch        INTEGER NOT NULL DEFAULT 1,
      snapshot     BLOB NOT NULL,
      snapshot_seq INTEGER NOT NULL DEFAULT 0,
      bytes        INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT NOT NULL DEFAULT (${NOW}),
      updated_at   TEXT NOT NULL DEFAULT (${NOW}),
      PRIMARY KEY (site, name)
    )`);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS doc_updates (
      site   TEXT NOT NULL,
      name   TEXT NOT NULL,
      epoch  INTEGER NOT NULL,
      seq    INTEGER NOT NULL,
      "update" BLOB NOT NULL,
      by     TEXT NOT NULL,
      at     TEXT NOT NULL DEFAULT (${NOW}),
      PRIMARY KEY (site, name, epoch, seq)
    )`);
}

// Sites without an owner email are locked until one is assigned here. Never replaces an owner.
export async function backfillOwnerEmails(pairs: { handle: string; email: string }[]): Promise<void> {
  for (const { handle, email } of pairs) {
    await sql`UPDATE sites SET owner_email = ${email} WHERE owner_email IS NULL AND creator = ${handle}`;
  }
}

// A creator is the email local part it signed in with, so on a one-domain instance the
// owner is recoverable from it. Anything that isn't a plain local part is left alone.
const PLAIN_HANDLE = /^[a-z0-9][a-z0-9._+-]*$/;

export async function backfillOwnerDomain(domain: string): Promise<void> {
  for (const { name, creator } of (await sql`SELECT name, creator FROM sites WHERE owner_email IS NULL`) as { name: string; creator: string }[]) {
    if (creator === SEED_CREATOR || !PLAIN_HANDLE.test(creator)) continue;
    await sql`UPDATE sites SET owner_email = ${`${creator}@${domain}`} WHERE name = ${name} AND owner_email IS NULL`;
  }
}

// SQLite has no ADD COLUMN IF NOT EXISTS; a database created before the column existed
// needs the explicit check.
async function addSqliteColumn(table: string, column: string, ddl: string): Promise<void> {
  const cols = (await sql.unsafe(`PRAGMA table_info(${table})`)) as { name: string }[];
  if (cols.some((c) => c.name === column)) return;
  await sql.unsafe(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

// Run the hourly events prune exactly once (events are only needed for the replay
// window, so the table stays small). Idempotent — safe to call on every reconnect.
let pruneStarted = false;
function startPrune(): void {
  if (pruneStarted) return;
  pruneStarted = true;
  const prune = () => {
    sql.unsafe(`DELETE FROM events WHERE at < ${hoursAgo(EVENT_RETENTION_HOURS)}`).catch(() => {});
    sql.unsafe(`DELETE FROM connector_calls WHERE at < ${hoursAgo(CONNECTOR_AUDIT_RETENTION_HOURS)}`).catch(() => {});
  };
  prune();
  setInterval(prune, 60 * 60 * 1000).unref?.();
}

// Health monitor — ping postgres every few seconds and self-heal. Without this the
// app latches `ready = false` on the first connection blip (it booted before
// postgres was up, or postgres restarted) and serves 503s for every db-backed
// route until the process is restarted by hand — which is exactly how the live
// instance went dark after a postgres bounce.
let monitorStarted = false;
let dbChecking = false;
function startMonitor(): void {
  if (monitorStarted) return;
  monitorStarted = true;
  const tick = async () => {
    if (dbChecking) return;
    dbChecking = true;
    try {
      // One retry: a probe that lands on a connection the pool is closing fails once and
      // recovers on the next, and that is not a postgres outage.
      await sql`SELECT 1`.catch(() => sql`SELECT 1`);
      if (!ready) await initDb();   // connection is back — re-migrate (idempotent) + flip ready
    } catch (e) {
      if (ready) {
        ready = false;
        console.warn(`db: unavailable (${(e as Error).message}) — db-backed APIs will 503; reconnecting…`);
      }
    } finally {
      dbChecking = false;
    }
  };
  setInterval(tick, 4000).unref?.();
}

// ---- in-process change feed (single-pod dev; PG LISTEN/NOTIFY when multi-pod) ----

export interface ChangeEvent {
  seq: number;
  site: string;
  collection: string;
  type: "create" | "update" | "delete";
  doc: unknown;
  cursor: string;
}

type Listener = (ev: ChangeEvent) => void;
const listeners = new Set<Listener>();

export function onChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export async function emitChange(
  site: string,
  collection: string,
  type: ChangeEvent["type"],
  doc: unknown,
): Promise<void> {
  const [row] = await sql.unsafe(
    `INSERT INTO events (site, collection, type, doc)
     VALUES ($1, $2, $3, ${jsonArg("$4")})
     RETURNING seq`,
    [site, collection, type, jsonParam(doc)],
  );
  const ev: ChangeEvent = { seq: Number(row.seq), site, collection, type, doc, cursor: String(row.seq) };
  for (const fn of listeners) fn(ev);
}

export const EVENT_RETENTION_HOURS = 24;
// The only record of who made the platform's credential do what.
export const CONNECTOR_AUDIT_RETENTION_HOURS = 90 * 24;

export async function replaySince(
  site: string,
  collection: string,
  since: string,
): Promise<ChangeEvent[] | "expired"> {
  const seq = Number(since);
  if (!Number.isFinite(seq)) return "expired";
  const [oldest] = await sql.unsafe(
    `SELECT min(seq) AS min FROM events
     WHERE site = $1 AND collection = $2 AND at > ${hoursAgo(EVENT_RETENTION_HOURS)}`,
    [site, collection],
  );
  // A NULL min means the window holds nothing, which is "your cursor aged out",
  // not "you're caught up" — returning [] there tells the client it missed nothing.
  if (oldest?.min === null || oldest?.min === undefined) return "expired";
  if (seq < Number(oldest.min) - 1) return "expired";
  const rows = await sql`
    SELECT seq, type, doc FROM events
    WHERE site = ${site} AND collection = ${collection} AND seq > ${seq}
    ORDER BY seq`;
  return rows.map((r: { seq: string; type: ChangeEvent["type"]; doc: unknown }) => ({
    seq: Number(r.seq),
    site,
    collection,
    type: r.type,
    doc: r.doc,
    cursor: String(r.seq),
  }));
}
