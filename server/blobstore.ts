import { lstat, mkdir, rename, rm, rmdir, readdir, stat } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { tmpdir } from "node:os";
import { config } from "./config";
import { WorldsError } from "./errors";
import { awsCreds } from "./awscreds";

// A served blob: a body Response accepts, plus the metadata for ETag/caching.
export interface Stored {
  body: Blob | ReadableStream | ReturnType<typeof Bun.file>;
  size: number;
  mtime: number; // epoch ms
  type?: string;
  etag?: string;
}

export interface UploadInfo {
  name: string;
  size: number;
  uploaded_at: string;
}

export interface AssetInfo {
  path: string;
  size: number;
  mtime: number; // epoch ms
}

// Storage is behind this seam so sites + uploads can live on local disk, an S3
// bucket, or both (a LayeredBlobStore reads local-then-remote). Reads return a
// normalized Stored so any backend serves identically.
export interface BlobStore {
  init(): Promise<void>;
  stagingDir(): string;
  swapSite(site: string, stagedDir: string): Promise<void>;
  readSite(site: string, path: string): Promise<Stored | null>;
  putUpload(site: string, name: string, data: Blob): Promise<{ size: number }>;
  readUpload(site: string, name: string): Promise<Stored | null>;
  listUploads(site: string): Promise<UploadInfo[]>;
  deleteUpload(site: string, name: string): Promise<boolean>;
  uploadsBytes(site: string): Promise<number>;
  // Everything stored under a site — its files and its uploads.
  removeSite(site: string): Promise<void>;
  // Assets sit beside a site's files and outlive its deploys.
  readAsset(site: string, path: string): Promise<Stored | null>;
  listAssets(site: string): Promise<AssetInfo[]>;
  // Takes a finished local file and makes it the asset; the file is gone afterwards.
  putAsset(site: string, path: string, file: string): Promise<void>;
  deleteAsset(site: string, path: string): Promise<boolean>;
  removeSiteAssets(site: string): Promise<void>;
}

// Reject path traversal; join into a clean relative key/path. The check has to run on
// the raw parts: normalize() collapses "site/../other" down to "other", so a check on
// the result would find no ".." and silently hand back a path in a different site.
function safeRel(...parts: string[]): string {
  for (const part of parts) {
    if (part.split(/[/\\]/).includes("..")) throw new WorldsError("invalid_request", "bad path");
  }
  return normalize(join("/", ...parts)).replace(/^\/+/, "");
}

export class LocalBlobStore implements BlobStore {
  constructor(private root: string = config.dataDir) {}

  async init() {
    await mkdir(join(this.root, "sites"), { recursive: true });
    await mkdir(join(this.root, "uploads"), { recursive: true });
    await mkdir(join(this.root, "assets"), { recursive: true });
    await mkdir(join(this.root, "staging"), { recursive: true });
  }

  stagingDir(): string {
    return join(this.root, "staging", crypto.randomUUID());
  }

  private abs(kind: "sites" | "uploads" | "assets", site: string, rest = ""): string {
    return join(this.root, kind, safeRel(site, rest));
  }

  async swapSite(site: string, stagedDir: string): Promise<void> {
    const live = this.abs("sites", site);
    const old = `${live}.old-${Date.now()}`;
    let moved = false;
    try {
      await rename(live, old);
      moved = true;
    } catch {
      /* first deploy */
    }
    try {
      await rename(stagedDir, live);
    } catch (e) {
      // The old tree is already out of the way, so a failure here (ENOSPC, EXDEV,
      // permissions) would otherwise leave the site serving nothing at all.
      if (moved) await rename(old, live).catch(() => {});
      throw e;
    }
    await rm(old, { recursive: true, force: true });
  }

  private async read(full: string): Promise<Stored | null> {
    try {
      const f = Bun.file(full);
      const s = await f.stat();
      if (s.isDirectory()) return null;
      return { body: f, size: s.size, mtime: s.mtime.getTime() };
    } catch {
      return null;
    }
  }

  readSite(site: string, path: string): Promise<Stored | null> {
    return this.read(this.abs("sites", site, path));
  }

  async putUpload(site: string, name: string, data: Blob): Promise<{ size: number }> {
    const target = this.abs("uploads", site, name);
    await mkdir(this.abs("uploads", site), { recursive: true });
    await Bun.write(target, data);
    return { size: data.size };
  }

  readUpload(site: string, name: string): Promise<Stored | null> {
    return this.read(this.abs("uploads", site, name));
  }

  async listUploads(site: string): Promise<UploadInfo[]> {
    try {
      const dir = this.abs("uploads", site);
      const names = await readdir(dir);
      const stats = await Promise.all(names.map(async (name) => ({ name, s: await stat(join(dir, name)) })));
      return stats
        .filter(({ s }) => s.isFile())
        .map(({ name, s }) => ({ name, size: s.size, uploaded_at: s.mtime.toISOString() }))
        .sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));
    } catch {
      return [];
    }
  }

  async deleteUpload(site: string, name: string): Promise<boolean> {
    try {
      await rm(this.abs("uploads", site, name));
      return true;
    } catch {
      return false;
    }
  }

  async uploadsBytes(site: string): Promise<number> {
    return (await this.listUploads(site)).reduce((n, f) => n + f.size, 0);
  }

  async removeSite(site: string): Promise<void> {
    await rm(this.abs("sites", site), { recursive: true, force: true });
    await rm(this.abs("uploads", site), { recursive: true, force: true });
  }

  readAsset(site: string, path: string): Promise<Stored | null> {
    return this.read(this.abs("assets", site, path));
  }

  async listAssets(site: string): Promise<AssetInfo[]> {
    const walk = async (dir: string, base: string): Promise<AssetInfo[]> => {
      const names = await readdir(dir).catch(() => [] as string[]);
      const out = await Promise.all(names.map(async (name) => {
        const s = await lstat(join(dir, name));
        const rel = base ? `${base}/${name}` : name;
        if (s.isDirectory()) return walk(join(dir, name), rel);
        return s.isFile() ? [{ path: rel, size: s.size, mtime: s.mtime.getTime() }] : [];
      }));
      return out.flat();
    };
    return (await walk(this.abs("assets", site), "")).sort((a, b) => a.path.localeCompare(b.path));
  }

  async putAsset(site: string, path: string, file: string): Promise<void> {
    const target = this.abs("assets", site, path);
    await mkdir(dirname(target), { recursive: true });
    await rename(file, target);
  }

  async deleteAsset(site: string, path: string): Promise<boolean> {
    const target = this.abs("assets", site, path);
    try {
      await rm(target);
    } catch {
      return false;
    }
    const root = this.abs("assets", site);
    for (let dir = dirname(target); dir.startsWith(`${root}/`); dir = dirname(dir)) {
      if (!(await rmdir(dir).then(() => true, () => false))) break;
    }
    return true;
  }

  async removeSiteAssets(site: string): Promise<void> {
    await rm(this.abs("assets", site), { recursive: true, force: true });
  }
}

// Remote backend on any S3-compatible store (AWS S3, R2, MinIO…) via Bun's native
// S3 client. Untested without a live bucket; the local path is the default.
export class S3BlobStore implements BlobStore {
  private cached: { client: Bun.S3Client; fingerprint: string } | null = null;
  constructor(private opts: { bucket: string; region?: string; endpoint?: string }) {}

  // Container-delivered credentials expire, so the client is rebuilt whenever the pair
  // behind it changes; one built at boot starts failing a few hours in. Keyed on the
  // credential so the steady state is still a single reused object.
  private async client(): Promise<Bun.S3Client> {
    const creds = await awsCreds();
    const fingerprint = creds ? `${creds.accessKeyId}:${creds.sessionToken ?? ""}` : "";
    if (this.cached?.fingerprint === fingerprint) return this.cached.client;
    const client = new Bun.S3Client({
      bucket: this.opts.bucket,
      ...(this.opts.region ? { region: this.opts.region } : {}),
      ...(this.opts.endpoint ? { endpoint: this.opts.endpoint } : {}),
      ...(creds?.accessKeyId ? { accessKeyId: creds.accessKeyId } : {}),
      ...(creds?.secretAccessKey ? { secretAccessKey: creds.secretAccessKey } : {}),
      ...(creds?.sessionToken ? { sessionToken: creds.sessionToken } : {}),
    });
    this.cached = { client, fingerprint };
    return client;
  }

  async init() {}

  // Deploys still stage to local disk; swapSite uploads the staged tree to S3.
  stagingDir(): string {
    return join(tmpdir(), "worlds-staging", crypto.randomUUID());
  }

  private async walk(dir: string, base = ""): Promise<{ abs: string; rel: string }[]> {
    const out = await Promise.all((await readdir(dir)).map(async (name) => {
      const abs = join(dir, name);
      const s = await stat(abs);
      return s.isDirectory() ? this.walk(abs, join(base, name)) : [{ abs, rel: join(base, name) }];
    }));
    return out.flat();
  }

  // S3 returns at most 1000 keys per call, so an unpaginated list silently truncates:
  // a redeploy would leave the tail of the old site behind, an uploads listing would
  // hide files, and the quota computed from it would under-count.
  private async listAll(prefix: string): Promise<NonNullable<Bun.S3ListObjectsResponse["contents"]>> {
    const all: NonNullable<Bun.S3ListObjectsResponse["contents"]> = [];
    let token: string | undefined;
    do {
      const res = await (await this.client()).list({ prefix, ...(token ? { continuationToken: token } : {}) });
      if (res?.contents) all.push(...res.contents);
      token = res?.isTruncated ? res.nextContinuationToken : undefined;
    } while (token);
    return all;
  }

  private async deletePrefix(prefix: string): Promise<void> {
    for (const obj of await this.listAll(prefix)) {
      if (obj.key) await (await this.client()).file(obj.key).delete().catch(() => {});
    }
  }

  async swapSite(site: string, stagedDir: string): Promise<void> {
    const prefix = `sites/${safeRel(site)}/`;
    await this.deletePrefix(prefix);
    for (const { abs, rel } of await this.walk(stagedDir)) {
      await (await this.client()).file(prefix + rel).write(Bun.file(abs));
    }
  }

  private async read(key: string): Promise<Stored | null> {
    try {
      const f = (await this.client()).file(key);
      const s = await f.stat();
      return {
        body: f,
        size: s.size,
        mtime: new Date(s.lastModified ?? Date.now()).getTime(),
        // An S3File has no type of its own; this is the one a local file at that path gets.
        type: Bun.file(key).type,
        ...(s.etag ? { etag: `"${s.etag.replace(/"/g, "")}"` } : {}),
      };
    } catch {
      return null;
    }
  }

  readSite(site: string, path: string): Promise<Stored | null> {
    return this.read(`sites/${safeRel(site, path)}`);
  }

  async putUpload(site: string, name: string, data: Blob): Promise<{ size: number }> {
    await (await this.client()).file(`uploads/${safeRel(site, name)}`).write(data);
    return { size: data.size };
  }

  readUpload(site: string, name: string): Promise<Stored | null> {
    return this.read(`uploads/${safeRel(site, name)}`);
  }

  async listUploads(site: string): Promise<UploadInfo[]> {
    const prefix = `uploads/${safeRel(site)}/`;
    const contents = await this.listAll(prefix).catch(() => []);
    return contents
      .filter((o) => o.key && !o.key.endsWith("/"))
      .map((o) => ({
        name: o.key!.slice(prefix.length),
        size: o.size ?? 0,
        uploaded_at: new Date(o.lastModified ?? Date.now()).toISOString(),
      }))
      .sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));
  }

  async deleteUpload(site: string, name: string): Promise<boolean> {
    try {
      await (await this.client()).file(`uploads/${safeRel(site, name)}`).delete();
      return true;
    } catch {
      return false;
    }
  }

  async uploadsBytes(site: string): Promise<number> {
    return (await this.listUploads(site)).reduce((n, f) => n + f.size, 0);
  }

  async removeSite(site: string): Promise<void> {
    await this.deletePrefix(`sites/${safeRel(site)}/`);
    await this.deletePrefix(`uploads/${safeRel(site)}/`);
  }

  readAsset(site: string, path: string): Promise<Stored | null> {
    return this.read(`assets/${safeRel(site, path)}`);
  }

  async listAssets(site: string): Promise<AssetInfo[]> {
    const prefix = `assets/${safeRel(site)}/`;
    const contents = await this.listAll(prefix).catch(() => []);
    return contents
      .filter((o) => o.key && !o.key.endsWith("/"))
      .map((o) => ({ path: o.key!.slice(prefix.length), size: o.size ?? 0, mtime: new Date(o.lastModified ?? Date.now()).getTime() }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async putAsset(site: string, path: string, file: string): Promise<void> {
    await (await this.client()).file(`assets/${safeRel(site, path)}`).write(Bun.file(file));
    await rm(file, { force: true });
  }

  async deleteAsset(site: string, path: string): Promise<boolean> {
    const f = (await this.client()).file(`assets/${safeRel(site, path)}`);
    try {
      if (!(await f.exists())) return false;
      await f.delete();
      return true;
    } catch {
      return false;
    }
  }

  async removeSiteAssets(site: string): Promise<void> {
    await this.deletePrefix(`assets/${safeRel(site)}/`);
  }
}

// Two sources at once: writes go to `primary` (e.g. S3); reads fall through
// primary → fallback (e.g. bundled apps shipped on local disk).
export class LayeredBlobStore implements BlobStore {
  constructor(private primary: BlobStore, private fallback: BlobStore) {}

  async init() {
    await Promise.all([this.primary.init(), this.fallback.init()]);
  }
  stagingDir(): string {
    return this.primary.stagingDir();
  }
  swapSite(site: string, stagedDir: string): Promise<void> {
    return this.primary.swapSite(site, stagedDir);
  }
  async readSite(site: string, path: string): Promise<Stored | null> {
    return (await this.primary.readSite(site, path)) ?? this.fallback.readSite(site, path);
  }
  putUpload(site: string, name: string, data: Blob) {
    return this.primary.putUpload(site, name, data);
  }
  async readUpload(site: string, name: string): Promise<Stored | null> {
    return (await this.primary.readUpload(site, name)) ?? this.fallback.readUpload(site, name);
  }
  async listUploads(site: string): Promise<UploadInfo[]> {
    const seen = new Set<string>();
    const merged: UploadInfo[] = [];
    for (const u of [...(await this.primary.listUploads(site)), ...(await this.fallback.listUploads(site))]) {
      if (seen.has(u.name)) continue;
      seen.add(u.name);
      merged.push(u);
    }
    return merged;
  }
  async deleteUpload(site: string, name: string): Promise<boolean> {
    // Both layers: readUpload falls through, so deleting only the primary would report
    // success while the file stays readable from the fallback.
    const [inPrimary, inFallback] = await Promise.all([
      this.primary.deleteUpload(site, name),
      this.fallback.deleteUpload(site, name),
    ]);
    return inPrimary || inFallback;
  }
  uploadsBytes(site: string): Promise<number> {
    return this.primary.uploadsBytes(site);
  }
  async removeSite(site: string): Promise<void> {
    // Both layers, as deleteUpload does: reads fall through, so a site left in the
    // fallback would keep serving after its owner deleted it.
    await Promise.all([this.primary.removeSite(site), this.fallback.removeSite(site)]);
  }
  async readAsset(site: string, path: string): Promise<Stored | null> {
    return (await this.primary.readAsset(site, path)) ?? this.fallback.readAsset(site, path);
  }
  async listAssets(site: string): Promise<AssetInfo[]> {
    const primary = await this.primary.listAssets(site);
    const seen = new Set(primary.map((a) => a.path));
    const merged = [...primary, ...(await this.fallback.listAssets(site)).filter((a) => !seen.has(a.path))];
    return merged.sort((a, b) => a.path.localeCompare(b.path));
  }
  putAsset(site: string, path: string, file: string): Promise<void> {
    return this.primary.putAsset(site, path, file);
  }
  async deleteAsset(site: string, path: string): Promise<boolean> {
    const [inPrimary, inFallback] = await Promise.all([
      this.primary.deleteAsset(site, path),
      this.fallback.deleteAsset(site, path),
    ]);
    return inPrimary || inFallback;
  }
  async removeSiteAssets(site: string): Promise<void> {
    await Promise.all([this.primary.removeSiteAssets(site), this.fallback.removeSiteAssets(site)]);
  }
}

// Bundled/seeded apps always live on local disk (shipped in the image). When an
// S3 bucket is configured, deploys + uploads go to S3 and reads fall through to
// the local bundle — "one local and one remote source of apps".
export const localStore = new LocalBlobStore();
export const store: BlobStore = config.s3Bucket
  ? new LayeredBlobStore(
      new S3BlobStore({
        bucket: config.s3Bucket,
        ...(config.s3Region ? { region: config.s3Region } : {}),
        ...(config.s3Endpoint ? { endpoint: config.s3Endpoint } : {}),
      }),
      localStore,
    )
  : localStore;
