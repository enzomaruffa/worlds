import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The S3 store end to end, against an in-process stand-in for the S3 API: pages, uploads
// and assets served from the bucket, and the SQLite snapshot a stop leaves there.

const RUN = Date.now().toString(36);
const ROOT = new URL("..", import.meta.url).pathname;
const OWNER = `s3${RUN}@x.test`;

interface Obj { body: Uint8Array<ArrayBuffer>; mtime: Date; etag: string }

// Path-style GET/HEAD (with Range), PUT, DELETE and ListObjectsV2 over one in-memory map.
function fakeS3() {
  const objects = new Map<string, Obj>();
  const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const [, bucket, ...rest] = url.pathname.split("/");
      const key = decodeURIComponent(rest.join("/"));
      if (!key && req.method === "GET") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const items = [...objects].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
        const contents = items.map(([k, o]) =>
          `<Contents><Key>${xml(k)}</Key><LastModified>${o.mtime.toISOString()}</LastModified><ETag>"${o.etag}"</ETag>` +
          `<Size>${o.body.byteLength}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join("");
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${xml(prefix)}</Prefix>` +
            `<KeyCount>${items.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
          { headers: { "content-type": "application/xml" } },
        );
      }
      if (req.method === "PUT") {
        const body = new Uint8Array(await req.arrayBuffer());
        const etag = new Bun.CryptoHasher("md5").update(body).digest("hex");
        objects.set(key, { body, mtime: new Date(), etag });
        return new Response(null, { headers: { etag: `"${etag}"` } });
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      const o = objects.get(key);
      if (!o) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404, headers: { "content-type": "application/xml" } });
      const headers: Record<string, string> = {
        etag: `"${o.etag}"`, "last-modified": o.mtime.toUTCString(), "accept-ranges": "bytes", "content-type": "application/octet-stream",
      };
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), o.body.byteLength - 1) : o.body.byteLength - 1;
        headers["content-range"] = `bytes ${start}-${end}/${o.body.byteLength}`;
        headers["content-length"] = String(end - start + 1);
        return new Response(req.method === "HEAD" ? null : o.body.slice(start, end + 1), { status: 206, headers });
      }
      headers["content-length"] = String(o.body.byteLength);
      return new Response(req.method === "HEAD" ? null : o.body, { headers });
    },
  });
  return { objects, endpoint: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

async function waitUp(base: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) return; } catch { /* booting */ }
    await Bun.sleep(100);
  }
  throw new Error("server did not boot");
}

async function bundle(files: Record<string, string>): Promise<Blob> {
  const dir = await mkdtemp(join(tmpdir(), "world-bundle-"));
  for (const [name, content] of Object.entries(files)) await Bun.write(join(dir, name), content);
  const tar = join(dir, "out.tgz");
  Bun.spawnSync(["tar", "-czf", tar, "-C", dir, ...Object.keys(files)], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const blob = new Blob([await Bun.file(tar).arrayBuffer()]);
  await rm(dir, { recursive: true, force: true });
  return blob;
}

function s3Env(s3: { endpoint: string }, port: number, dir: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>), WORLDS_PORT: String(port), WORLDS_DATA_DIR: dir, WORLDS_DEV: "1",
    WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0", WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "",
    WORLDS_S3_BUCKET: "worlds-test", WORLDS_S3_ENDPOINT: s3.endpoint, WORLDS_S3_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test-secret", ...extra,
  };
  for (const k of ["AWS_SESSION_TOKEN", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", "AWS_CONTAINER_AUTHORIZATION_TOKEN"]) delete env[k];
  return env;
}

describe("serving from the S3 store", () => {
  const PORT = 18100 + Math.floor(Math.random() * 400);
  const BASE = `http://localhost:${PORT}`;
  const SITE = `s3-${RUN}`;
  const s3 = fakeS3();
  let proc: ReturnType<typeof Bun.spawn>;
  let dir: string;
  let owner: string;

  const at = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
    fetch(`${BASE}${path}`, { ...init, headers: { host: `${SITE}.worlds.localhost`, "x-auth-request-email": OWNER, "x-worlds-csrf": "1", ...headers } });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-s3-"));
    const env = s3Env(s3, PORT, dir);
    proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
    await waitUp(BASE);
    const r = Bun.spawnSync(["bun", "server/admin.ts", "token", "create-owner", "--email", OWNER, "--label", "s3"], { cwd: ROOT, env });
    owner = r.stdout.toString().split("\n").find((l) => l.startsWith("wt_"))!;

    const form = new FormData();
    form.set("site", SITE);
    form.set("bundle", await bundle({ "index.html": `<h1>from s3 ${SITE}</h1>`, "app.js": "console.log(1)", "my pic+1%.txt": "spaced" }), "bundle.tgz");
    const deployed = await at("/api/v1/deploy", {}, { method: "POST", body: form });
    expect(deployed.status).toBe(200);
    const up = new FormData();
    up.set("file", new Blob(["0123456789"]), "digits.txt");
    expect((await at("/api/v1/uploads", {}, { method: "POST", body: up })).status).toBe(200);
  });
  afterAll(async () => {
    proc?.kill();
    s3.stop();
    await rm(dir, { recursive: true, force: true });
  });

  test("the files really live in the bucket, under their own names", () => {
    expect(s3.objects.has(`sites/${SITE}/index.html`)).toBe(true);
    expect(s3.objects.has(`sites/${SITE}/my pic+1%.txt`)).toBe(true);
    expect(s3.objects.has(`uploads/${SITE}/digits.txt`)).toBe(true);
  });

  test("a page is served with its type, a validator, and 304 on revalidation", async () => {
    const page = await at("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toStartWith("text/html");
    expect(page.headers.get("location")).toBeNull();
    expect(await page.text()).toBe(`<h1>from s3 ${SITE}</h1>`);
    const etag = page.headers.get("etag")!;
    expect(etag).toBe(`"${s3.objects.get(`sites/${SITE}/index.html`)!.etag}"`);
    expect((await at("/", { "if-none-match": etag })).status).toBe(304);
    const js = await at("/app.js");
    expect(js.headers.get("content-type")).toStartWith("text/javascript");
    expect(await js.text()).toBe("console.log(1)");
    expect(await (await at(`/${encodeURIComponent("my pic+1%.txt")}`)).text()).toBe("spaced");
  });

  test("uploads answer whole and ranged reads", async () => {
    const whole = await at(`/u/${SITE}/digits.txt`);
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe("0123456789");
    const part = await at(`/u/${SITE}/digits.txt`, { range: "bytes=2-5" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await part.text()).toBe("2345");
  });

  test("a resumable asset lands in the bucket and is served from it", async () => {
    const bytes = new Uint8Array(300_000);
    crypto.getRandomValues(bytes);
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const api = (method: string, path: string, body?: unknown) => fetch(`${BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${owner}`, "x-worlds-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const started = await (await api("POST", `/api/v1/assets/${SITE}`, { path: "data/big.bin", size: bytes.byteLength, sha256 })).json();
    const patched = await fetch(`${BASE}/api/v1/assets/uploads/${started.upload_id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${owner}`, "content-type": "application/offset+octet-stream", "upload-offset": "0" },
      body: bytes,
    });
    expect(patched.ok).toBe(true);
    expect((await api("POST", `/api/v1/assets/uploads/${started.upload_id}/complete`, {})).status).toBe(200);
    expect(s3.objects.get(`assets/${SITE}/data/big.bin`)?.body.byteLength).toBe(bytes.byteLength);

    const whole = await at("/data/big.bin");
    expect(whole.status).toBe(200);
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(bytes);
    const part = await at("/data/big.bin", { range: "bytes=100000-100009" });
    expect(part.status).toBe(206);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(100000, 100010));
  });
});

describe("the SQLite snapshot on stop", () => {
  const PORT = 18600 + Math.floor(Math.random() * 400);
  const BASE = `http://localhost:${PORT}`;
  const SITE = `snap-${RUN}`;
  const s3 = fakeS3();
  const dirs: string[] = [];

  async function boot(): Promise<ReturnType<typeof Bun.spawn>> {
    const dir = await mkdtemp(join(tmpdir(), "worlds-snap-"));
    dirs.push(dir);
    const env = s3Env(s3, PORT, dir, { WORLDS_DB: "sqlite", DATABASE_URL: "", WORLDS_DB_SNAPSHOT_SECONDS: "3600" });
    const proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
    await waitUp(BASE);
    return proc;
  }
  const at = (path: string, init: RequestInit = {}) =>
    fetch(`${BASE}${path}`, { ...init, headers: { host: `${SITE}.worlds.localhost`, "x-auth-request-email": OWNER, "x-worlds-csrf": "1", "content-type": "application/json" } });

  afterAll(async () => {
    s3.stop();
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  test("a write just before SIGTERM survives a restart on a fresh disk", async () => {
    const first = await boot();
    const form = new FormData();
    form.set("site", SITE);
    form.set("bundle", await bundle({ "index.html": "<h1>snap</h1>" }), "bundle.tgz");
    expect((await fetch(`${BASE}/api/v1/deploy`, { method: "POST", body: form, headers: { host: `${SITE}.worlds.localhost`, "x-auth-request-email": OWNER, "x-worlds-csrf": "1" } })).status).toBe(200);
    expect((await at("/api/v1/db/notes", { method: "POST", body: JSON.stringify({ msg: "last words" }) })).status).toBe(200);
    expect(s3.objects.has("db/worlds.sqlite")).toBe(false);

    first.kill("SIGTERM");
    expect(await first.exited).toBe(0);
    expect(s3.objects.has("db/worlds.sqlite")).toBe(true);

    const second = await boot();
    try {
      const notes = await (await at("/api/v1/db/notes")).json();
      expect(notes.items.map((n: { data: { msg: string } }) => n.data.msg)).toEqual(["last words"]);
    } finally {
      second.kill("SIGTERM");
      await second.exited;
    }
  });
});
