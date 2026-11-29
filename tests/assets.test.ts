import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { connect } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const PORT = 11100 + Math.floor(Math.random() * 400);
const BASE = `http://localhost:${PORT}`;
const SECRET = "assets-secret";
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
const OWNER = `as${RUN}@x.com`;
const OTHER = `as-other${RUN}@x.com`;
const SITE = `as-${RUN}`;
const MAX_ASSET = 1_000_000;

let proc: ReturnType<typeof Bun.spawn>;
let dir: string;
let env: Record<string, string>;
let owner: string;
let other: string;

function sealAs(secret: string, typ: string, obj: object): string {
  const key = createHmac("sha256", secret).update(`worlds/v2/${typ}`).digest();
  const payload = Buffer.from(JSON.stringify({ ...obj, typ })).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("hex")}`;
}
const cookie = (email: string) =>
  ({ cookie: `world_session=${sealAs(SECRET, "session", { email, name: "Tester", picture: "", exp: Date.now() + 3_600_000 })}` });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function mintOwner(email: string): string {
  const r = Bun.spawnSync(["bun", "server/admin.ts", "token", "create-owner", "--email", email, "--label", "assets"], { cwd: ROOT, env });
  const token = (r.stdout.toString() + r.stderr.toString()).split("\n").find((l) => l.startsWith("wt_"));
  if (r.exitCode !== 0 || !token) throw new Error(`create-owner failed: ${r.stdout}${r.stderr}`);
  return token;
}

async function deploy(site: string, files: Record<string, string | Uint8Array>, token: string) {
  const tmp = await mkdtemp(join(tmpdir(), "assets-bundle-"));
  for (const [name, content] of Object.entries(files)) await Bun.write(join(tmp, name), content);
  const tar = join(tmp, "out.tgz");
  Bun.spawnSync(["tar", "-czf", tar, "-C", tmp, ...Object.keys(files)]);
  const form = new FormData();
  form.set("site", site);
  form.set("bundle", new Blob([await Bun.file(tar).arrayBuffer()]), "bundle.tgz");
  const res = await fetch(`${BASE}/api/v1/deploy`, { method: "POST", headers: { "x-worlds-csrf": "1", ...bearer(token) }, body: form });
  await rm(tmp, { recursive: true, force: true });
  if (res.status !== 200) throw new Error(`deploy failed: ${res.status} ${await res.text()}`);
}

const api = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  fetch(`${BASE}${path}`, {
    method,
    headers: { "x-worlds-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

const patch = (id: string, offset: number, bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = bearer(owner)) =>
  fetch(`${BASE}/api/v1/assets/uploads/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/offset+octet-stream", "upload-offset": String(offset), ...headers },
    body: bytes,
  });

const page = (path: string, headers: Record<string, string> = {}) =>
  fetch(`${BASE}${path}`, { headers: { host: `${SITE}.worlds.localhost`, ...bearer(owner), ...headers } });

function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}
const sha256 = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

async function start(path: string, bytes: Uint8Array<ArrayBuffer>, digest = sha256(bytes)) {
  const res = await api("POST", `/api/v1/assets/${SITE}`, bearer(owner), { path, size: bytes.byteLength, sha256: digest });
  expect(res.status).toBe(200);
  return (await res.json()) as { exists: boolean; upload_id: string; offset: number };
}

// A PATCH that announces a full chunk, sends part of it, then hangs up.
function droppedPatch(id: string, offset: number, declared: number, sent: Uint8Array): Promise<void> {
  return new Promise((resolve) => {
    const sock = connect(PORT, "127.0.0.1", () => {
      sock.write(
        `PATCH /api/v1/assets/uploads/${id} HTTP/1.1\r\nHost: localhost:${PORT}\r\nAuthorization: Bearer ${owner}\r\n` +
          `Content-Type: application/offset+octet-stream\r\nUpload-Offset: ${offset}\r\nContent-Length: ${declared}\r\n\r\n`,
      );
      sock.write(sent, () => setTimeout(() => { sock.destroy(); resolve(); }, 100));
    });
    sock.on("error", () => resolve());
  });
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "worlds-assets-"));
  env = {
    ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir, WORLDS_DEV: "0", WORLDS_AUTH: "google",
    WORLDS_SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret",
    WORLDS_PUBLIC_ORIGIN: BASE, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0", WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "",
    WORLDS_ASSET_MAX_BYTES: String(MAX_ASSET),
  } as Record<string, string>;
  proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* booting */ }
    await Bun.sleep(100);
  }
  owner = mintOwner(OWNER);
  other = mintOwner(OTHER);
  await deploy(SITE, { "index.html": "<h1>assets</h1>" }, owner);
});

afterAll(async () => {
  proc?.kill();
  await rm(dir, { recursive: true, force: true });
});

describe("assets", () => {
  const BUILD = randomBytes(2500);

  test("a dropped upload resumes from the offset HEAD reports and the bytes match", async () => {
    const s = await start("game/build.bin", BUILD);
    expect(s).toMatchObject({ exists: false, offset: 0 });
    expect((await patch(s.upload_id, 0, BUILD.slice(0, 1000))).status).toBe(200);

    await droppedPatch(s.upload_id, 1000, 1000, BUILD.slice(1000, 1400));
    const head = await fetch(`${BASE}/api/v1/assets/uploads/${s.upload_id}`, { method: "HEAD", headers: bearer(owner) });
    expect(head.status).toBe(200);
    const offset = Number(head.headers.get("upload-offset"));
    expect(offset).toBeGreaterThanOrEqual(1000);
    expect(offset).toBeLessThanOrEqual(1400);

    const again = await start("game/build.bin", BUILD);
    expect(again.upload_id).toBe(s.upload_id);
    expect(again.offset).toBe(offset);

    for (let at = offset; at < BUILD.byteLength; at += 1000) {
      const res = await patch(s.upload_id, at, BUILD.slice(at, Math.min(at + 1000, BUILD.byteLength)));
      expect(res.status).toBe(200);
      expect(Number(res.headers.get("upload-offset"))).toBe(Math.min(at + 1000, BUILD.byteLength));
    }
    const done = await api("POST", `/api/v1/assets/uploads/${s.upload_id}/complete`, bearer(owner), {});
    expect(done.status).toBe(200);
    expect((await done.json()).sha256).toBe(sha256(BUILD));

    const served = await page("/game/build.bin");
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(BUILD);

    const listed = await (await api("GET", `/api/v1/assets/${SITE}`, bearer(owner))).json();
    expect(listed.items).toContainEqual(expect.objectContaining({ path: "game/build.bin", size: 2500, sha256: sha256(BUILD) }));
    expect((await start("game/build.bin", BUILD)).exists).toBe(true);
  });

  test("a PATCH at the wrong offset is 409 with the current offset", async () => {
    const bytes = randomBytes(300);
    const s = await start("wrong-offset.bin", bytes);
    expect((await patch(s.upload_id, 0, bytes.slice(0, 100))).status).toBe(200);
    const res = await patch(s.upload_id, 5, bytes.slice(5, 100));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatchObject({ code: "conflict", offset: 100 });
  });

  test("a sha256 mismatch on complete is 400 and nothing is served", async () => {
    const bytes = randomBytes(500);
    const s = await start("bad-hash.bin", bytes, sha256(randomBytes(500)));
    expect((await patch(s.upload_id, 0, bytes)).status).toBe(200);
    expect((await api("POST", `/api/v1/assets/uploads/${s.upload_id}/complete`, bearer(owner), {})).status).toBe(400);
    expect((await page("/bad-hash.bin")).status).toBe(404);
    expect((await fetch(`${BASE}/api/v1/assets/uploads/${s.upload_id}`, { method: "HEAD", headers: bearer(owner) })).status).toBe(404);
  });

  test("an asset answers Range requests on the site host", async () => {
    const ranged = await page("/game/build.bin", { range: "bytes=10-19" });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 10-19/2500");
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(BUILD.slice(10, 20));
    expect(ranged.headers.get("cache-control")).toStartWith("private");
  });

  test("a redeploy keeps assets, and a bundle file at the same path wins", async () => {
    await deploy(SITE, { "index.html": "<h1>v2</h1>", "game/build.bin": "from the bundle" }, owner);
    expect(await (await page("/game/build.bin")).text()).toBe("from the bundle");
    await deploy(SITE, { "index.html": "<h1>v3</h1>" }, owner);
    expect(new Uint8Array(await (await page("/game/build.bin")).arrayBuffer())).toEqual(BUILD);
  });

  test("only the site owner's bearer token may write, list or delete", async () => {
    const bytes = randomBytes(100);
    const s = await start("guarded.bin", bytes);
    const body = { path: "x.bin", size: 1, sha256: sha256(new Uint8Array(1)) };
    for (const headers of [cookie(OWNER), {}]) {
      const expected = "cookie" in headers ? 403 : 401;
      expect((await api("POST", `/api/v1/assets/${SITE}`, headers, body)).status).toBe(expected);
      expect((await patch(s.upload_id, 0, bytes, headers)).status).toBe(expected);
      expect((await api("DELETE", `/api/v1/assets/${SITE}/game/build.bin`, headers)).status).toBe(expected);
      expect((await api("GET", `/api/v1/assets/${SITE}`, headers)).status).toBe(expected);
    }
    expect((await patch(s.upload_id, 0, bytes, bearer(other))).status).toBe(403);
    const asOther = async () => [
      (await api("POST", `/api/v1/assets/${SITE}`, bearer(other), body)).status,
      (await api("DELETE", `/api/v1/assets/${SITE}/game/build.bin`, bearer(other))).status,
      (await api("GET", `/api/v1/assets/${SITE}`, bearer(other))).status,
    ];
    const visibility = async (v: string) =>
      expect((await api("PUT", `/api/v1/admin/sites/${SITE}/visibility`, bearer(owner), { visibility: v })).status).toBe(200);
    // Another owner can't see a restricted site, so it gets the missing-site answer.
    expect(await asOther()).toEqual([404, 404, 404]);
    await visibility("members");
    expect(await asOther()).toEqual([403, 403, 403]);
    await visibility("restricted");
    expect((await page("/game/build.bin")).status).toBe(200);
  });

  test("bad paths are 400 and an oversized asset is refused", async () => {
    const digest = sha256(new Uint8Array(1));
    for (const path of ["../x", ".env", "a/../../b", "a/.git/config", "/abs", "a//b", "", "a/b/c/d/e/f/g/h/i"]) {
      const res = await api("POST", `/api/v1/assets/${SITE}`, bearer(owner), { path, size: 1, sha256: digest });
      expect(res.status).toBe(400);
    }
    expect((await api("DELETE", `/api/v1/assets/${SITE}/..%2Fx`, bearer(owner))).status).toBe(400);
    expect((await api("DELETE", `/api/v1/assets/${SITE}/.env`, bearer(owner))).status).toBe(400);
    const big = await api("POST", `/api/v1/assets/${SITE}`, bearer(owner), { path: "big.bin", size: MAX_ASSET + 1, sha256: digest });
    expect(big.status).toBe(413);
  });

  test("the CLI pushes, lists, skips an unchanged file and removes it", async () => {
    const home = await mkdtemp(join(tmpdir(), "worlds-cli-home-"));
    await mkdir(join(home, ".worlds"), { recursive: true });
    await Bun.write(join(home, ".worlds", "credentials.json"), JSON.stringify({ token: owner }));
    const zip = randomBytes(3000);
    const file = join(home, "Client.zip");
    await Bun.write(file, zip);
    const cli = (...args: string[]) => {
      const r = Bun.spawnSync(["bun", "cli/worlds.ts", "assets", ...args], { cwd: ROOT, env: { ...process.env, HOME: home, WORLDS_URL: BASE } });
      return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
    };
    try {
      const push = cli("push", SITE, file, "--prefix", "play");
      expect(push.out).toContain("✓ play/Client.zip");
      expect(push.code).toBe(0);
      expect(new Uint8Array(await (await page("/play/Client.zip")).arrayBuffer())).toEqual(zip);

      const ls = cli("ls", SITE);
      expect(ls.code).toBe(0);
      expect(ls.out).toContain("play/Client.zip");
      expect(ls.out).toContain(sha256(zip).slice(0, 12));

      const again = cli("push", SITE, file, "--prefix", "play/");
      expect(again.code).toBe(0);
      expect(again.out).toContain("= play/Client.zip unchanged");

      const removed = cli("rm", SITE, "play/Client.zip");
      expect(removed.code).toBe(0);
      expect((await page("/play/Client.zip")).status).toBe(404);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("deleting the site removes its assets", async () => {
    const gone = `${SITE}-gone`;
    await deploy(gone, { "index.html": "<h1>gone</h1>" }, owner);
    const bytes = randomBytes(200);
    const res = await api("POST", `/api/v1/assets/${gone}`, bearer(owner), { path: "f.bin", size: 200, sha256: sha256(bytes) });
    const s = await res.json();
    expect((await patch(s.upload_id, 0, bytes)).status).toBe(200);
    expect((await api("POST", `/api/v1/assets/uploads/${s.upload_id}/complete`, bearer(owner), {})).status).toBe(200);
    expect((await api("DELETE", `/api/v1/sites/${gone}`, bearer(owner))).status).toBe(200);
    expect(await Bun.file(join(dir, "assets", gone, "f.bin")).exists()).toBe(false);
    await deploy(gone, { "index.html": "<h1>back</h1>" }, owner);
    expect((await (await api("GET", `/api/v1/assets/${gone}`, bearer(owner))).json()).items).toEqual([]);
  });
});
