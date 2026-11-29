import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config } from "./config";
import { awsCreds } from "./awscreds";

// Durability for the SQLite backend without a volume: the database file lives on the
// pod's disk (which may be ephemeral) and its consistent snapshot lives in the same S3
// bucket as sites and uploads. Restore on boot, snapshot on a timer and on shutdown.
//
// The trade is explicit: a hard crash loses writes since the last snapshot, bounded by
// WORLDS_DB_SNAPSHOT_SECONDS. A graceful stop (a rollout, a scale-down) loses nothing
// because SIGTERM snapshots before exiting. That is the right shape for a single-writer
// install that would rather not operate a database server or a volume; anything that
// cannot afford the crash window should run Postgres instead.

const KEY = "db/worlds.sqlite";

async function client(): Promise<Bun.S3Client | null> {
  if (!config.s3Bucket) return null;
  const creds = await awsCreds();
  return new Bun.S3Client({
    bucket: config.s3Bucket,
    ...(config.s3Region ? { region: config.s3Region } : {}),
    ...(config.s3Endpoint ? { endpoint: config.s3Endpoint } : {}),
    ...(creds?.accessKeyId ? { accessKeyId: creds.accessKeyId } : {}),
    ...(creds?.secretAccessKey ? { secretAccessKey: creds.secretAccessKey } : {}),
    ...(creds?.sessionToken ? { sessionToken: creds.sessionToken } : {}),
  });
}

// Pull the snapshot down before the database is opened. A local file always wins: it is
// either newer than the snapshot or the snapshot does not exist yet.
export async function restoreSqlite(file: string): Promise<void> {
  const s3 = await client();
  if (!s3) return;
  try {
    if (await Bun.file(file).exists()) return;
    const remote = s3.file(KEY);
    if (!(await remote.exists())) return;
    await Bun.write(file, await remote.arrayBuffer());
    console.log(`db: restored ${KEY} from s3`);
  } catch (e) {
    // Boot anyway — an empty database is recoverable, refusing to start is not.
    console.warn(`db: could not restore from s3 (${(e as Error).message}) — starting fresh`);
  }
}

type Db = { unsafe(text: string): Promise<unknown> };

let timer: ReturnType<typeof setInterval> | null = null;
let db: Db | null = null;
let running: Promise<void> | null = null;

// VACUUM INTO, not a copy of the live file: it writes a consistent database even while
// the WAL has uncommitted frames, and it compacts on the way out.
async function write(sql: Db): Promise<void> {
  const tmp = join(tmpdir(), `worlds-snap-${crypto.randomUUID()}.sqlite`);
  try {
    const s3 = await client();
    if (!s3) return;
    await sql.unsafe(`VACUUM INTO '${tmp}'`);
    await s3.file(KEY).write(Bun.file(tmp));
  } catch (e) {
    console.warn(`db: snapshot to s3 failed (${(e as Error).message})`);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

// Callers share a run in flight.
function snapshot(sql: Db): Promise<void> {
  return (running ??= write(sql).finally(() => {
    running = null;
  }));
}

export function startSqliteSnapshots(sql: Db): void {
  if (!config.s3Bucket || timer) return;
  db = sql;
  timer = setInterval(() => void snapshot(sql), config.dbSnapshotSeconds * 1000);
  timer.unref?.();
}

// The server's shutdown calls this last, after everything that still writes to the
// database has flushed. A run already in flight started before those writes, so it
// is awaited and a fresh one follows.
export async function finalSnapshot(): Promise<void> {
  if (!db) return;
  if (timer) clearInterval(timer);
  timer = null;
  await running;
  await snapshot(db);
}
