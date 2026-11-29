import { closeSync, openSync, writeSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { config, LIMITS } from "./config";
import { WorldsError, json } from "./errors";
import { store } from "./blobstore";
import { serveStored } from "./serve";
import { sql, requireDb } from "./db";
import { NOW } from "./dialect";
import { requireOwnerToken, type Identity } from "./identity";
import { ownerEmail, requireDeployer, requireSiteOwner } from "./ownership";
import { getSiteOr404, siteUrl } from "./sites";

// Large files a site serves beside its bundle. They are uploaded in resumable chunks
// (Cloudflare caps a request body near 100 MB) and outlive every redeploy.

const STAGING = join(config.dataDir, "staging", "assets");
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const UPLOAD_ID = /^au_[0-9a-f]{24}$/;
const SEGMENT = /^[\w][\w.\- ]*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MiB = 1024 * 1024;

interface Session {
  upload_id: string;
  site: string;
  path: string;
  size: number;
  sha256: string;
  owner_email: string;
  created_at: string;
}

const partFile = (id: string) => join(STAGING, `${id}.part`);
const metaFile = (id: string) => join(STAGING, `${id}.json`);

function validPath(p: string): boolean {
  if (!p || p.length > 512 || p.includes("..")) return false;
  const segments = p.split("/");
  return segments.length <= 8 && segments.every((s) => SEGMENT.test(s));
}

function assetPath(raw: unknown): string {
  if (typeof raw !== "string" || !validPath(raw)) {
    throw new WorldsError("invalid_request", "path must be up to 8 segments of [A-Za-z0-9_][A-Za-z0-9_.- ]*, at most 512 chars, with no '..'");
  }
  return raw;
}

function assetUrl(site: string, path: string): string {
  return `${siteUrl(site).replace(/\/$/, "")}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

async function siteOwner(req: Request, site: string): Promise<Identity> {
  const who = requireOwnerToken(req);
  requireDeployer(who);
  requireSiteOwner(await getSiteOr404(site), who, "update");
  return who;
}

async function loadSession(id: string): Promise<Session> {
  if (!UPLOAD_ID.test(id)) throw new WorldsError("not_found", "no such upload");
  try {
    return JSON.parse(await readFile(metaFile(id), "utf8")) as Session;
  } catch {
    throw new WorldsError("not_found", "no such upload");
  }
}

async function sessionFor(req: Request, id: string): Promise<{ session: Session; who: Identity }> {
  const who = requireOwnerToken(req);
  requireDeployer(who);
  const session = await loadSession(id);
  if (session.owner_email !== ownerEmail(who)) throw new WorldsError("forbidden", "this upload belongs to someone else");
  return { session, who };
}

async function sessions(): Promise<Session[]> {
  const names = (await readdir(STAGING).catch(() => [] as string[])).filter((n) => n.endsWith(".json"));
  const loaded = await Promise.all(names.map((n) => loadSession(n.slice(0, -5)).catch(() => null)));
  return loaded.filter((s): s is Session => s !== null);
}

async function discard(id: string): Promise<void> {
  writers.delete(id);
  await rm(partFile(id), { force: true });
  await rm(metaFile(id), { force: true });
}

// The newest request on an upload wins. A writer left behind by a dropped connection
// stops before its next write, so the offset a resuming client reads is final.
interface Writer {
  gen: number;
  finishing: boolean;
}
const writers = new Map<string, Writer>();

function takeOver(id: string): { w: Writer; gen: number } {
  let w = writers.get(id);
  if (!w) {
    w = { gen: 0, finishing: false };
    writers.set(id, w);
  }
  return { w, gen: ++w.gen };
}

async function offsetOf(id: string): Promise<number> {
  try {
    return (await stat(partFile(id))).size;
  } catch {
    throw new WorldsError("not_found", "no such upload");
  }
}

async function assetRow(site: string, path: string): Promise<{ size: number; sha256: string } | null> {
  const rows = await sql`SELECT size, sha256 FROM assets WHERE site = ${site} AND path = ${path}`;
  const r = rows[0] as { size: unknown; sha256: string } | undefined;
  return r ? { size: Number(r.size), sha256: r.sha256 } : null;
}

// A replaced asset frees its own bytes, so only the other paths count against the cap.
async function requireRoom(site: string, path: string, size: number): Promise<void> {
  const rows = await sql`SELECT COALESCE(SUM(size), 0) AS n FROM assets WHERE site = ${site} AND path <> ${path}`;
  if (Number(rows[0]?.n ?? 0) + size > LIMITS.assetsPerSiteBytes) {
    throw new WorldsError("quota_exceeded", `site asset quota (${Math.round(LIMITS.assetsPerSiteBytes / MiB)} MiB) reached`);
  }
}

async function startUpload(req: Request, site: string): Promise<Response> {
  requireDb();
  const who = await siteOwner(req, site);
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") throw new WorldsError("invalid_request", "expected a JSON object {path, size, sha256}");
  const path = assetPath(body.path);
  const size = body.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
    throw new WorldsError("invalid_request", "size must be a whole number of bytes");
  }
  if (size > LIMITS.assetBytes) {
    throw new WorldsError("payload_too_large", `an asset is at most ${Math.round(LIMITS.assetBytes / MiB)} MiB`);
  }
  const sha256 = typeof body.sha256 === "string" ? body.sha256.toLowerCase() : "";
  if (!SHA256.test(sha256)) throw new WorldsError("invalid_request", "sha256 must be 64 hex characters");

  const row = await assetRow(site, path);
  if (row && row.sha256 === sha256 && row.size === size && (await store.readAsset(site, path))) {
    return json({ exists: true, path, size, sha256, url: assetUrl(site, path) });
  }
  await requireRoom(site, path, size);

  const email = ownerEmail(who);
  const pending = (await sessions()).find((s) =>
    s.site === site && s.path === path && s.size === size && s.sha256 === sha256 && s.owner_email === email);
  if (pending) {
    takeOver(pending.upload_id);
    const offset = await offsetOf(pending.upload_id).catch(() => null);
    if (offset !== null) return json({ exists: false, upload_id: pending.upload_id, offset, chunk_bytes: LIMITS.assetChunkBytes });
    await discard(pending.upload_id);
  }

  const id = `au_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
  const session: Session = { upload_id: id, site, path, size, sha256, owner_email: email, created_at: new Date().toISOString() };
  await mkdir(STAGING, { recursive: true });
  await writeFile(partFile(id), new Uint8Array(0));
  await writeFile(metaFile(id), JSON.stringify(session));
  return json({ exists: false, upload_id: id, offset: 0, chunk_bytes: LIMITS.assetChunkBytes });
}

async function headUpload(req: Request, id: string): Promise<Response> {
  const { session } = await sessionFor(req, id);
  takeOver(id);
  const offset = await offsetOf(id);
  return new Response(null, {
    headers: { "upload-offset": String(offset), "upload-length": String(session.size), "cache-control": "no-store" },
  });
}

async function patchUpload(req: Request, id: string): Promise<Response> {
  const { session } = await sessionFor(req, id);
  const type = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/offset+octet-stream") {
    throw new WorldsError("invalid_request", "expected content-type: application/offset+octet-stream");
  }
  const claimed = Number(req.headers.get("upload-offset") ?? NaN);
  if (!Number.isSafeInteger(claimed) || claimed < 0) throw new WorldsError("invalid_request", "missing Upload-Offset header");
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > LIMITS.assetChunkBytes) {
    throw new WorldsError("payload_too_large", `a chunk is at most ${LIMITS.assetChunkBytes / MiB} MiB`);
  }

  const { w, gen } = takeOver(id);
  if (w.finishing) throw new WorldsError("conflict", "upload is being completed");
  const offset = await offsetOf(id);
  if (claimed !== offset) throw new WorldsError("conflict", `upload is at offset ${offset}`, undefined, { offset });
  const room = Math.min(LIMITS.assetChunkBytes, session.size - offset);

  let pos = offset;
  // Sync writes: FileHandle.write holds every chunk until GC (~300 MiB RSS per 64 MiB
  // chunk). A sync write also finishes before another request on this upload runs,
  // which takeOver relies on.
  const fd = openSync(partFile(id), "r+");
  try {
    if (req.body) {
      const reader = req.body.getReader();
      for (;;) {
        let next: Awaited<ReturnType<typeof reader.read>>;
        try {
          next = await reader.read();
        } catch {
          throw new WorldsError("invalid_request", "upload body ended early", undefined, { offset: pos });
        }
        if (next.done) break;
        const chunk = next.value;
        if (w.gen !== gen) throw new WorldsError("conflict", "a newer request took over this upload", undefined, { offset: pos });
        if (pos - offset + chunk.byteLength > room) {
          reader.cancel().catch(() => {});
          throw new WorldsError("payload_too_large", `a chunk is at most ${LIMITS.assetChunkBytes / MiB} MiB and may not pass the declared size`, undefined, { offset: pos });
        }
        writeSync(fd, chunk, 0, chunk.byteLength, pos);
        pos += chunk.byteLength;
      }
    }
  } finally {
    closeSync(fd);
  }
  return json({ offset: pos }, { headers: { "upload-offset": String(pos) } });
}

async function sha256Of(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

async function completeUpload(req: Request, id: string): Promise<Response> {
  requireDb();
  const { session, who } = await sessionFor(req, id);
  requireSiteOwner(await getSiteOr404(session.site), who, "update");
  const { w } = takeOver(id);
  if (w.finishing) throw new WorldsError("conflict", "upload is being completed");
  w.finishing = true;
  try {
    const offset = await offsetOf(id);
    if (offset !== session.size) {
      throw new WorldsError("conflict", `upload is at ${offset} of ${session.size} bytes`, undefined, { offset });
    }
    const got = await sha256Of(partFile(id));
    if (got !== session.sha256) {
      await discard(id);
      throw new WorldsError("invalid_request", `sha256 mismatch: the uploaded bytes hash to ${got}`);
    }
    await requireRoom(session.site, session.path, session.size);
    await store.putAsset(session.site, session.path, partFile(id));
    await sql.unsafe(
      `INSERT INTO assets (site, path, size, sha256, updated_at) VALUES ($1, $2, $3, $4, ${NOW})
       ON CONFLICT (site, path) DO UPDATE SET size = $3, sha256 = $4, updated_at = ${NOW}`,
      [session.site, session.path, session.size, session.sha256],
    );
    await discard(id);
    return json({
      path: session.path,
      size: session.size,
      sha256: session.sha256,
      url: assetUrl(session.site, session.path),
    });
  } finally {
    w.finishing = false;
  }
}

async function listSiteAssets(req: Request, site: string): Promise<Response> {
  requireDb();
  await siteOwner(req, site);
  const rows = (await sql`
    SELECT path, size, sha256, updated_at FROM assets WHERE site = ${site} ORDER BY path`) as Record<string, unknown>[];
  return json({
    items: rows.map((r) => ({
      path: r.path,
      size: Number(r.size),
      sha256: r.sha256,
      updated_at: new Date(r.updated_at as string).toISOString(),
    })),
  });
}

async function deleteSiteAsset(req: Request, site: string, segments: string[]): Promise<Response> {
  requireDb();
  await siteOwner(req, site);
  let raw: string;
  try {
    raw = segments.map(decodeURIComponent).join("/");
  } catch {
    throw new WorldsError("invalid_request", "bad asset path");
  }
  const path = assetPath(raw);
  const deleted = await store.deleteAsset(site, path);
  await sql`DELETE FROM assets WHERE site = ${site} AND path = ${path}`;
  return json({ deleted, path });
}

// rest: what follows /api/v1/assets/.
export function handleAssets(req: Request, rest: string[]): Promise<Response> {
  const m = req.method;
  if (rest[0] === "uploads" && rest[1]) {
    if (rest.length === 2 && m === "HEAD") return headUpload(req, rest[1]);
    if (rest.length === 2 && m === "PATCH") return patchUpload(req, rest[1]);
    if (rest.length === 3 && rest[2] === "complete" && m === "POST") return completeUpload(req, rest[1]);
  } else if (rest.length === 1 && rest[0]) {
    if (m === "POST") return startUpload(req, rest[0]);
    if (m === "GET") return listSiteAssets(req, rest[0]);
  } else if (rest.length >= 2 && rest[0] && m === "DELETE") {
    return deleteSiteAsset(req, rest[0], rest.slice(1));
  }
  throw new WorldsError("not_found", `no such endpoint: ${m} ${new URL(req.url).pathname}`);
}

// Served only when the bundle has no file at `path`; the caller picks the cache policy.
export async function serveAsset(req: Request, site: string, path: string, cacheControl: string): Promise<Response | null> {
  const rel = path.replace(/^\/+/, "");
  if (!validPath(rel)) return null;
  const st = await store.readAsset(site, rel);
  return st ? serveStored(req, st, { cacheControl }) : null;
}

export async function discardSiteUploads(site: string): Promise<void> {
  for (const s of await sessions()) if (s.site === site) await discard(s.upload_id);
}

// A session nobody has written to for a day is abandoned.
async function sweepStaging(): Promise<void> {
  const latest = new Map<string, number>();
  for (const name of await readdir(STAGING).catch(() => [] as string[])) {
    const id = name.replace(/\.(part|json)$/, "");
    const mtime = await stat(join(STAGING, name)).then((s) => s.mtimeMs, () => 0);
    latest.set(id, Math.max(latest.get(id) ?? 0, mtime));
  }
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, mtime] of latest) {
    if (mtime < cutoff && !writers.get(id)?.finishing) await discard(id).catch(() => {});
  }
}

export function startStagingSweep(): void {
  void sweepStaging();
  setInterval(() => void sweepStaging(), 60 * 60 * 1000).unref?.();
}
