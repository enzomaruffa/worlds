import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { collectionRule, parseManifestPolicies } from "../server/policies";

// Spins the real server (random port, temp data dir) against the compose
// Postgres. These double as the seed of the golden contract corpus (Draft B):
// anything asserted here may never change shape.

const PORT = 8421 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}`;
// Postgres persists across runs while the data dir doesn't — unique site names isolate runs.
const RUN = Date.now().toString(36);
const S1 = `t1-${RUN}`;
const S2 = `t2-${RUN}`;
let proc: ReturnType<typeof Bun.spawn>;
let dataDir: string;
let devOwnerToken: string;

function req(method: string, path: string, opts: { body?: unknown; raw?: Blob; site?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = {
    host: `${opts.site ?? S1}.worlds.localhost`,
    "x-worlds-csrf": "1",
    ...(opts.headers ?? {}),
  };
  let body: BodyInit | undefined = opts.raw;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  return fetch(`${BASE}${path}`, { method, headers, body });
}

// The server's token format: one HMAC key per token type, derived from the session secret.
function sealAs(secret: string, typ: string, obj: object): string {
  const key = createHmac("sha256", secret).update(`worlds/v2/${typ}`).digest();
  const payload = Buffer.from(JSON.stringify({ ...obj, typ })).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("hex")}`;
}

async function bundle(files: Record<string, string>): Promise<Blob> {
  const dir = await mkdtemp(join(tmpdir(), "world-bundle-"));
  for (const [name, content] of Object.entries(files)) await Bun.write(join(dir, name), content);
  const tar = join(dir, "out.tgz");
  Bun.spawnSync(["tar", "-czf", tar, "-C", dir, ...Object.keys(files)]);
  const blob = new Blob([await Bun.file(tar).arrayBuffer()], { type: "application/gzip" });
  await rm(dir, { recursive: true, force: true });
  return blob;
}

async function deploy(site: string, files: Record<string, string> = { "index.html": `<h1>${site}</h1>` }) {
  return req("POST", `/api/v1/deploy?site=${site}`, { raw: await bundle(files), site: "home" });
}

// New sites start restricted; tests that read one as another signed-in user open it first.
async function toMembers(site: string) {
  const res = await fetch(`${BASE}/api/v1/admin/sites/${site}/visibility`, {
    method: "PUT",
    headers: { authorization: `Bearer ${devOwnerToken}`, "content-type": "application/json" },
    body: JSON.stringify({ visibility: "members" }),
  });
  if (res.status !== 200) throw new Error(`visibility failed: ${res.status} ${await res.text()}`);
}

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "world-data-"));
  proc = Bun.spawn(["bun", "server/index.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dataDir, WORLDS_DEV: "1", WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    try {
      up = (await fetch(`${BASE}/healthz`)).ok;
    } catch { /* booting */ }
    if (!up) await Bun.sleep(100);
  }
  if (!up) throw new Error("server did not boot");
  const minted = Bun.spawnSync(["bun", "server/admin.ts", "token", "create-owner", "--email", "dev@localhost", "--label", "e2e"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, WORLDS_DATA_DIR: dataDir, WORLDS_DEV: "1" },
  });
  devOwnerToken = minted.stdout.toString().split("\n").find((l) => l.startsWith("wt_"))!;
  if (!devOwnerToken) throw new Error(`create-owner failed: ${minted.stderr.toString()}`);
});

afterAll(async () => {
  proc?.kill();
  await rm(dataDir, { recursive: true, force: true });
});

describe("hosting", () => {
  test("deploy → live, overwrite → updated", async () => {
    const res = await deploy(S1, { "index.html": "<h1>v1</h1>" });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.site).toBe(S1);
    await toMembers(S1);
    expect(out.deploy_id).toStartWith("dp_");

    const page = await req("GET", "/", { site: S1 });
    expect(await page.text()).toContain("v1");
    expect(page.headers.get("cache-control")).toBe("private, no-cache");
    expect(page.headers.get("etag")).toBeTruthy();

    await deploy(S1, { "index.html": "<h1>v2</h1>" });
    expect(await (await req("GET", "/", { site: S1 })).text()).toContain("v2");
  });

  test("manifest: tags, a bundled cover, and an unknown category as a warning", async () => {
    const site = `${S1}-m`;
    const res = await deploy(site, {
      "index.html": "<h1>m</h1>",
      "cover.png": "not really a png, the server checks the name not the bytes",
      ".world.json": JSON.stringify({ category: "datavis", tags: ["Linear", "retro", "linear"], thumbnail: "cover.png" }),
    });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toContain('"datavis"');
    expect(out.warnings[0]).toContain("misc");

    const s = await (await req("GET", `/api/v1/sites/${site}`, { site: "home" })).json();
    expect(s.category).toBe("misc");
    expect(s.tags).toEqual(["linear", "retro"]); // lowercased, de-duplicated
    expect(s.thumbnail).toBe("cover.png");
    expect(s.screenshot_url).toEndWith("/cover.png"); // set at deploy time, no worker involved

    // A tag is searchable as a whole slug.
    const byTag = await (await req("GET", "/api/v1/sites?q=retro", { site: "home" })).json();
    expect(byTag.items.map((x: { name: string }) => x.name)).toContain(site);
  });

  test("manifest: a bad tag or a missing cover refuses the deploy", async () => {
    const badTag = await deploy(`${S1}-t`, { "index.html": "<h1>t</h1>", ".world.json": JSON.stringify({ tags: ["has space"] }) });
    expect(badTag.status).toBe(400);
    expect((await badTag.json()).error.code).toBe("invalid_request");
    const noCover = await deploy(`${S1}-c`, { "index.html": "<h1>c</h1>", ".world.json": JSON.stringify({ thumbnail: "cover.png" }) });
    expect(noCover.status).toBe(400);
    expect((await noCover.json()).error.message).toContain("not in the bundle");
    // Refused before the swap: neither site exists.
    expect((await req("GET", `/api/v1/sites/${S1}-t`, { site: "home" })).status).toBe(404);
  });

  test("meta lists the categories every surface renders from", async () => {
    const meta = await (await req("GET", "/api/v1/meta", { site: "home" })).json();
    const ids = meta.categories.map((c: { id: string }) => c.id);
    expect(ids).toEqual(["games", "work", "tools", "experiments", "misc"]);
    for (const c of meta.categories) expect(c.color).toMatch(/^#[0-9a-f]{6}$/);
  });

  test("site files are privately cached by type and answer Range", async () => {
    const site = `${S1}-cc`;
    const res = await deploy(site, {
      "index.html": "<h1>cc</h1>",
      "app.js": "console.log(1)",
      "pic.png": "0123456789abcdef",
    });
    expect(res.status).toBe(200);
    const cc = async (path: string) => (await req("GET", path, { site })).headers.get("cache-control");
    expect(await cc("/")).toBe("private, no-cache");
    expect(await cc("/index.html")).toBe("private, no-cache");
    expect(await cc("/app.js")).toBe("private, no-store");
    expect(await cc("/pic.png")).toBe("private, max-age=3600");

    const part = await req("GET", "/pic.png", { site, headers: { range: "bytes=4-7" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 4-7/16");
    expect(part.headers.get("accept-ranges")).toBe("bytes");
    expect(await part.text()).toBe("4567");
    const head = await req("HEAD", "/pic.png", { site });
    expect(head.headers.get("content-length")).toBe("16");
    expect(await head.text()).toBe("");
    expect((await req("GET", "/pic.png", { site, headers: { range: "bytes=99-" } })).status).toBe(416);
  });

  test("etag revalidation returns 304", async () => {
    const first = await req("GET", "/", { site: S1 });
    const etag = first.headers.get("etag")!;
    const second = await req("GET", "/", { site: S1, headers: { "if-none-match": etag } });
    expect(second.status).toBe(304);
  });

  test("reserved names are rejected with the frozen error shape", async () => {
    const res = await deploy("api");
    expect(res.status).toBe(409);
    const out = await res.json();
    expect(out.error.code).toBe("reserved_name");
    expect(typeof out.error.message).toBe("string");
  });

  test("bundle without index.html is invalid_request", async () => {
    const res = await deploy("t-noindex", { "main.css": "body{}" });
    expect((await res.json()).error.code).toBe("invalid_request");
  });

  test("a bundle carrying a symlink is rejected (no reading the host's files)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "world-symlink-"));
    await Bun.write(join(dir, "index.html"), "<h1>bait</h1>");
    await symlink("/etc/passwd", join(dir, "leak.txt"));
    const tar = join(dir, "out.tgz");
    Bun.spawnSync(["tar", "-czf", tar, "-C", dir, "index.html", "leak.txt"]);
    const raw = new Blob([await Bun.file(tar).arrayBuffer()], { type: "application/gzip" });
    const res = await req("POST", `/api/v1/deploy?site=${S1}-link`, { raw, site: "home" });
    await rm(dir, { recursive: true, force: true });

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid_request");
    expect((await req("GET", "/leak.txt", { site: `${S1}-link` })).status).toBe(404);
  });

  test("unknown site 404s", async () => {
    expect((await req("GET", "/", { site: "nope" })).status).toBe(404);
  });

  test("deploy-folder takes JSON: text as strings, binary as base64", async () => {
    const site = `${S1}-folder`;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const html = `<!doctype html><script>document.write("<form action=x>")</script><h1>${site}</h1>`;
    const files = { "index.html": html, "img/logo.png": { base64: Buffer.from(png).toString("base64") } };
    expect((await req("POST", "/api/v1/deploy-folder", { site: "home", body: { site, files } })).status).toBe(200);
    expect(await (await req("GET", "/", { site })).text()).toContain(`<h1>${site}</h1>`);
    expect(new Uint8Array(await (await req("GET", "/img/logo.png", { site })).arrayBuffer())).toEqual(png);
  });

  test("deploy-folder refuses unsafe paths and bad file values", async () => {
    const send = (files: unknown) => req("POST", "/api/v1/deploy-folder", { site: "home", body: { site: `${S1}-folder-bad`, files } });
    expect((await (await send({ "index.html": "x", "../x.txt": "x" })).json()).error.message).toContain("unsafe path");
    expect((await (await send({ "index.html": { base64: "not base64!" } })).json()).error.code).toBe("invalid_request");
    expect((await (await send({ "index.html": 42 })).json()).error.code).toBe("invalid_request");
  });

  test("a form body is refused with a pointer to the raw format", async () => {
    const form = new FormData();
    form.set("bundle", await bundle({ "index.html": "<h1>old cli</h1>" }), "bundle.tgz");
    const site = `${S1}-form`;
    expect((await deploy(site)).status).toBe(200);
    const headers = { "x-worlds-csrf": "1" };
    const deployed = await fetch(`${BASE}/api/v1/deploy?site=${site}`, { method: "POST", headers: { ...headers, host: "home.worlds.localhost" }, body: form });
    expect((await deployed.json()).error.message).toContain("update the worlds CLI");
    const uploaded = await fetch(`${BASE}/api/v1/uploads`, { method: "POST", headers: { ...headers, host: `${site}.worlds.localhost` }, body: form });
    expect((await uploaded.json()).error.message).toContain("raw request body");
  });

  test("only the owner (first uploader) can overwrite a site", async () => {
    const site = `${S1}-owned`;
    expect((await deploy(site, { "index.html": "<h1>v1</h1>" })).status).toBe(200); // dev owns it

    const raw = await bundle({ "index.html": "<h1>hijack</h1>" });
    const intruder = await req("POST", `/api/v1/deploy?site=${site}`, { raw, site: "home", headers: { "x-auth-request-email": "intruder@example.com" } });
    expect(intruder.status).toBe(403);
    expect((await intruder.json()).error.code).toBe("forbidden");

    expect((await deploy(site, { "index.html": "<h1>v2</h1>" })).status).toBe(200); // owner still can
  });

  test("the owner can delete a site — files, uploads, data and the registry entry go, the name is free again", async () => {
    const site = `${S1}-gone`;
    expect((await deploy(site, { "index.html": "<h1>gone</h1>" })).status).toBe(200);
    await toMembers(site);
    expect((await req("POST", "/api/v1/db/things", { body: { a: 1 }, site })).status).toBe(200);
    expect((await req("POST", "/api/v1/uploads?name=x.txt", { raw: new Blob(["x"]), site })).status).toBe(200);
    expect((await req("GET", `/api/v1/db/sites/site_${site}?site=home`, { site: "home" })).status).toBe(200);

    const intruder = await req("DELETE", `/api/v1/sites/${site}`, { site: "home", headers: { "x-auth-request-email": "intruder@example.com" } });
    expect(intruder.status).toBe(403);

    const res = await req("DELETE", `/api/v1/sites/${site}`, { site: "home" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, site });

    expect((await req("GET", "/", { site })).status).toBe(404);
    expect((await req("GET", `/api/v1/sites/${site}`, { site: "home" })).status).toBe(404);
    expect((await req("GET", `/api/v1/sites/${site}/deploys`, { site: "home" })).status).toBe(404);
    expect((await req("GET", `/u/${site}/x.txt`, { site: "home" })).status).toBe(404);
    expect((await (await req("GET", `/api/v1/db/things?site=${site}`, { site: "home" })).json()).items).toEqual([]);
    expect((await req("GET", `/api/v1/db/sites/site_${site}?site=home`, { site: "home" })).status).toBe(404);

    const again = await (await deploy(site, { "index.html": "<h1>again</h1>" })).json();
    expect(again.created).toBe(true); // a fresh site, not an overwrite
  });

  test("reserved and unknown names cannot be deleted", async () => {
    expect((await req("DELETE", "/api/v1/sites/api", { site: "home" })).status).toBe(409);
    expect((await req("DELETE", `/api/v1/sites/${S1}-never-deployed`, { site: "home" })).status).toBe(404);
  });
});

describe("identity", () => {
  test("me returns the dev identity with frozen fields", async () => {
    const me = await (await req("GET", "/api/v1/me")).json();
    expect(me).toMatchObject({ email: "dev@localhost", name: "Dev", handle: "dev" });
    expect(me.avatar_url).toMatch(/^https:\/\/www\.gravatar\.com\/avatar\//);
  });

  test("gateway header wins over dev fallback", async () => {
    const me = await (await req("GET", "/api/v1/me", { headers: { "x-auth-request-email": "enzo.maruffa@example.com" } })).json();
    expect(me.handle).toBe("enzo.maruffa");
    expect(me.name).toBe("Enzo Maruffa");
  });

  test("mutations without csrf header are rejected", async () => {
    const res = await fetch(`${BASE}/api/v1/db/posts`, {
      method: "POST",
      headers: { host: "t1.worlds.localhost", "content-type": "application/json" },
      body: "{}",
    });
    expect((await res.json()).error.code).toBe("invalid_request");
  });
});

describe("worlds.db", () => {
  test("crud round-trip with envelope shape", async () => {
    const created = await (await req("POST", "/api/v1/db/posts", { body: { title: "hi", votes: 0 } })).json();
    expect(created.id).toStartWith("doc_");
    expect(created.data).toEqual({ title: "hi", votes: 0 });
    expect(created.created_by).toBe("dev");

    const got = await (await req("GET", `/api/v1/db/posts/${created.id}`)).json();
    expect(got.data.title).toBe("hi");

    const patched = await (await req("PATCH", `/api/v1/db/posts/${created.id}`, { body: { title: "hi!" } })).json();
    expect(patched.data).toEqual({ title: "hi!", votes: 0 });

    const bumped = await (await req("POST", `/api/v1/db/posts/${created.id}/increment`, { body: { field: "votes", by: 3 } })).json();
    expect(bumped.data.votes).toBe(3);

    const del = await (await req("DELETE", `/api/v1/db/posts/${created.id}`)).json();
    expect(del.deleted).toBe(true);
    const again = await (await req("DELETE", `/api/v1/db/posts/${created.id}`)).json();
    expect(again.deleted).toBe(false); // idempotent
  });

  test("filters, sort and cursor pagination", async () => {
    for (let i = 0; i < 5; i++) {
      await req("POST", "/api/v1/db/scores", { body: { n: i, team: i % 2 ? "red" : "blue" } });
    }
    const red = await (await req("GET", `/api/v1/db/scores?filter=${encodeURIComponent('{"team":"red"}')}`)).json();
    expect(red.items.length).toBe(2);

    const top = await (await req("GET", `/api/v1/db/scores?sort=-n&limit=2`)).json();
    expect(top.items.map((d: { data: { n: number } }) => d.data.n)).toEqual([4, 3]);

    const page1 = await (await req("GET", `/api/v1/db/scores?limit=3`)).json();
    expect(page1.items.length).toBe(3);
    expect(page1.next_cursor).toBeTruthy();
    const page2 = await (await req("GET", `/api/v1/db/scores?limit=3&cursor=${encodeURIComponent(page1.next_cursor)}`)).json();
    expect(page2.items.length).toBe(2);
    expect(page2.next_cursor).toBeNull();
  });

  test("filter ops: in (incl. empty → matches nothing, not invalid SQL)", async () => {
    for (const n of [1, 2, 3, 10]) await req("POST", "/api/v1/db/nums", { body: { n } });
    const sorted = (j: { items: { data: { n: number } }[] }) => j.items.map((d) => d.data.n).sort((a, b) => a - b);

    const inSome = await (await req("GET", `/api/v1/db/nums?filter=${encodeURIComponent('{"n":{"in":[2,10]}}')}`)).json();
    expect(sorted(inSome)).toEqual([2, 10]);

    const inEmpty = await req("GET", `/api/v1/db/nums?filter=${encodeURIComponent('{"n":{"in":[]}}')}`);
    expect(inEmpty.status).toBe(200);
    expect((await inEmpty.json()).items).toEqual([]);

    const gt = await (await req("GET", `/api/v1/db/nums?filter=${encodeURIComponent('{"n":{"gt":2}}')}`)).json();
    expect(sorted(gt)).toEqual([3, 10]);
  });

  test("documents are site-scoped by host", async () => {
    await req("POST", "/api/v1/db/secrets", { body: { v: 1 }, site: S1 });
    const other = await (await req("GET", "/api/v1/db/secrets", { site: S2 })).json();
    expect(other.items).toEqual([]);
  });

  test("cross-world reads are open via ?site=, writes stay host-scoped", async () => {
    const read = await (await req("GET", `/api/v1/db/secrets?site=${S1}`, { site: S2 })).json();
    expect(read.items.length).toBe(1);
    expect(read.items[0].data.v).toBe(1);
    // a write with ?site= still lands on the CALLER's site, not the target
    await req("POST", `/api/v1/db/secrets?site=${S1}`, { body: { sneaky: true }, site: S2 });
    const s1 = await (await req("GET", "/api/v1/db/secrets", { site: S1 })).json();
    expect(s1.items.length).toBe(1); // unchanged
  });

  test("the platform's home/sites collection is world-readable", async () => {
    // Filtered, not paged: an unfiltered read returns the first 50 sites in creation
    // order, and every past run of this suite leaves its sites behind in the dev db.
    const filter = encodeURIComponent(JSON.stringify({ name: S1 }));
    const sites = await (await req("GET", `/api/v1/db/sites?site=home&filter=${filter}`, { site: S1 })).json();
    expect(sites.items.map((d: { data: { name: string } }) => d.data.name)).toContain(S1);
  });

  test("oversized documents are payload_too_large", async () => {
    const res = await req("POST", "/api/v1/db/posts", { body: { blob: "x".repeat(300 * 1024) } });
    expect((await res.json()).error.code).toBe("payload_too_large");
  });

  test("if-unmodified-since-version: the current version writes, a stale one 409s", async () => {
    const doc = await (await req("POST", "/api/v1/db/versioned", { body: { n: 1 } })).json();
    const ok = await req("PATCH", `/api/v1/db/versioned/${doc.id}`, {
      body: { n: 2 },
      headers: { "if-unmodified-since-version": doc.updated_at },
    });
    expect(ok.status).toBe(200);

    const stale = await req("PATCH", `/api/v1/db/versioned/${doc.id}`, {
      body: { n: 3 },
      headers: { "if-unmodified-since-version": doc.updated_at },
    });
    expect(stale.status).toBe(409);
    const body = await stale.json();
    expect(body.error.code).toBe("conflict");
    expect(body.error.doc.data.n).toBe(2);
  });

  test("a merge that would outgrow the doc limit is refused", async () => {
    const doc = await (await req("POST", "/api/v1/db/growing", { body: { a: "x".repeat(200 * 1024) } })).json();
    const res = await req("PATCH", `/api/v1/db/growing/${doc.id}`, { body: { b: "y".repeat(100 * 1024) } });
    expect((await res.json()).error.code).toBe("payload_too_large");
  });

  test("a non-numeric limit is a bad request, not a 500", async () => {
    for (const bad of ["abc", "-5", "0", "1000", "1.5"]) {
      const res = await req("GET", `/api/v1/db/posts?limit=${bad}`);
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("invalid_request");
    }
  });

  test("increment rejects a non-finite step instead of 500ing", async () => {
    const doc = await (await req("POST", "/api/v1/db/counters", { body: { hits: 0 } })).json();
    const res = await req("POST", `/api/v1/db/counters/${doc.id}/increment`, { body: { field: "hits", by: 1e999 } });
    expect(res.status).toBe(400);
  });

  test("sort orders numbers numerically, not as text", async () => {
    const c = `scores${RUN.slice(-4)}`;
    for (const score of [9, 10, 100, 2]) await req("POST", `/api/v1/db/${c}`, { body: { score } });
    const desc = await (await req("GET", `/api/v1/db/${c}?sort=-score`)).json();
    expect(desc.items.map((d: { data: { score: number } }) => d.data.score)).toEqual([100, 10, 9, 2]);
  });
});

// worlds.rooms (the multi-instance lobby browser) is pure client SDK, but it
// rides this exact db contract: one collection holds directory docs (`_dir:1`)
// alongside each room's state doc (`_room:"inst:<id>"`), discovered by filter.
// These lock that shape down so the SDK's create/list/joinByCode/cleanup hold.
describe("worlds.rooms registry", () => {
  test("directory docs and instance state docs coexist and filter apart", async () => {
    const open = await (await req("POST", "/api/v1/db/chess", {
      body: { _dir: 1, id: "aaa", code: "K7QF", name: "Open table", private: false, status: "open", count: 1 },
    })).json();
    await req("POST", "/api/v1/db/chess", { body: { _dir: 1, id: "bbb", code: "M3PQ", name: "Private", private: true, status: "open", count: 1 } });
    await req("POST", "/api/v1/db/chess", { body: { _room: "inst:aaa", _rev: 0, board: [] } });

    // list() reads only the directory entries, never the instance state docs.
    const dir = await (await req("GET", `/api/v1/db/chess?filter=${encodeURIComponent('{"_dir":1}')}`)).json();
    expect(dir.items.map((d: { data: { code: string } }) => d.data.code).sort()).toEqual(["K7QF", "M3PQ"]);

    // joinByCode() is an AND filter on the directory entry.
    const byCode = await (await req("GET", `/api/v1/db/chess?filter=${encodeURIComponent('{"_dir":1,"code":"K7QF"}')}`)).json();
    expect(byCode.items.length).toBe(1);
    expect(byCode.items[0].data.name).toBe("Open table");

    // a room loads its own state doc by its instance key, ignoring directory docs.
    const state = await (await req("GET", `/api/v1/db/chess?filter=${encodeURIComponent('{"_room":"inst:aaa"}')}`)).json();
    expect(state.items.length).toBe(1);
    expect(state.items[0].data._room).toBe("inst:aaa");

    // leave()/sweep() removes the directory entry, dropping it from the list.
    await req("DELETE", `/api/v1/db/chess/${open.id}`);
    const after = await (await req("GET", `/api/v1/db/chess?filter=${encodeURIComponent('{"_dir":1}')}`)).json();
    expect(after.items.map((d: { data: { code: string } }) => d.data.code)).toEqual(["M3PQ"]);
  });
});

describe("uploads", () => {
  test("put, list, serve, delete", async () => {
    const put = await (await req("POST", "/api/v1/uploads?name=note.txt", { raw: new Blob(["hello bytes"], { type: "text/plain" }) })).json();
    expect(put.url).toBe(`/u/${S1}/note.txt`);

    const served = await req("GET", `/u/${S1}/note.txt`);
    expect(await served.text()).toBe("hello bytes");
    expect(served.headers.get("cache-control")).toBe("private, max-age=60");
    expect(served.headers.get("content-type")).toBe("text/plain; charset=utf-8");

    const part = await req("GET", `/u/${S1}/note.txt`, { headers: { range: "bytes=-5" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 6-10/11");
    expect(await part.text()).toBe("bytes");
    const unchanged = await req("GET", `/u/${S1}/note.txt`, { headers: { "if-none-match": served.headers.get("etag")! } });
    expect(unchanged.status).toBe(304);

    const list = await (await req("GET", "/api/v1/uploads")).json();
    expect(list.items.map((f: { name: string }) => f.name)).toContain("note.txt");

    const del = await (await req("DELETE", "/api/v1/uploads/note.txt")).json();
    expect(del.deleted).toBe(true);
  });

  test("markup is served as bytes, never as an active document", async () => {
    await req("POST", "/api/v1/uploads?name=x.html", { raw: new Blob(["<script>globalThis.pwned=1</script>"], { type: "text/html" }) });
    const served = await req("GET", `/u/${S1}/x.html`);
    expect(served.headers.get("content-type")).not.toContain("text/html");
    expect(served.headers.get("content-disposition")).toBe("attachment");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    await req("DELETE", "/api/v1/uploads/x.html");
  });

  test("an upload name cannot reach into another site's bucket", async () => {
    const res = await req("DELETE", `/api/v1/uploads/${encodeURIComponent(`../${S2}/note.txt`)}`);
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid_request");
  });
});

describe("collection rules", () => {
  const SR = `t-rules-${RUN}`;
  const SU = `t-rules-up-${RUN}`;
  const OTHER = { "x-auth-request-email": `other-${RUN}@example.com` };
  const manifest = {
    collections: {
      secret: { read: "owner" },
      locked: { write: "owner" },
      keyed: { write: "token" },
      "guest*": { create_only: true },
      "guestbook-open": {},
      "g*": { write: "owner" },
      typed: { fields: { title: { type: "string", maxLen: 20, plainText: true }, n: { type: "int", min: 0 } } },
      small: { max_bytes: 50 },
      capped: { max_docs: 2 },
    },
  };
  const as = (headers?: Record<string, string>) => ({ site: SR, ...(headers ? { headers } : {}) });
  const code = async (res: Response) => (await res.json()).error?.code;

  beforeAll(async () => {
    // `keyed` opens writes to API tokens, which only an owner token may allow.
    const raw = await bundle({ "index.html": "<h1>rules</h1>", ".world.json": JSON.stringify(manifest) });
    expect((await req("POST", `/api/v1/deploy?site=${SR}&allow_widen=1`, { raw, site: "home", headers: { authorization: `Bearer ${devOwnerToken}` } })).status).toBe(200);
    expect((await deploy(SU, { "index.html": "<h1>up</h1>", ".world.json": JSON.stringify({ uploads: { write: "owner" } }) })).status).toBe(200);
    await toMembers(SR);
    await toMembers(SU);
  });

  test("a bad rule fails the deploy and names the key", async () => {
    for (const [collections, key] of [
      [{ secret: { read: "everyone" } }, "collections.secret.read"],
      [{ "a*b": {} }, 'collections."a*b"'],
      [{ big: { max_bytes: 100_000 } }, "collections.big.max_bytes"],
      [{ f: { fields: { t: { type: "float" } } } }, "collections.f.fields.t.type"],
      [{ f: { fields: { t: { plainText: "yes" } } } }, "collections.f.fields.t.plainText"],
      [{ f: { owner: true } }, "collections.f.owner"],
    ] as const) {
      const res = await deploy(`${SR}-bad`, { "index.html": "x", ".world.json": JSON.stringify({ collections }) });
      expect(res.status).toBe(400);
      const err = (await res.json()).error;
      expect(err.code).toBe("invalid_request");
      expect(err.message).toContain(key);
    }
    const res = await deploy(`${SR}-bad`, { "index.html": "x", ".world.json": JSON.stringify({ uploads: { write: "anyone" } }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain("uploads.write");
  });

  test("an exact name beats a glob, a longer glob beats a shorter one, and the manifest round-trips", () => {
    const p = parseManifestPolicies(manifest);
    expect(collectionRule(p, "guestbook-open")).toEqual({});
    expect(collectionRule(p, "guestbook")).toEqual({ create_only: true });
    expect(collectionRule(p, "gx")).toEqual({ write: "owner" });
    expect(collectionRule(p, "posts")).toBeNull();
    expect(p.uploads.write).toBe("signed-in");
    expect(parseManifestPolicies({ ...JSON.parse(JSON.stringify(p)), docs: {} })).toEqual(p);
  });

  test("read: owner hides documents from non-owners on every read path", async () => {
    const doc = await (await req("POST", "/api/v1/db/secret", { body: { pin: 1234 }, ...as() })).json();
    expect((await req("GET", "/api/v1/db/secret", as())).status).toBe(200);
    expect((await req("GET", `/api/v1/db/secret/${doc.id}`, as())).status).toBe(200);
    expect((await req("GET", `/api/v1/db/secret?site=${SR}`)).status).toBe(200);

    expect(await code(await req("GET", "/api/v1/db/secret", as(OTHER)))).toBe("forbidden");
    expect(await code(await req("GET", `/api/v1/db/secret/${doc.id}`, as(OTHER)))).toBe("forbidden");
    expect(await code(await req("GET", `/api/v1/db/secret?site=${SR}`, { headers: OTHER }))).toBe("forbidden");
    const listing = await (await req("GET", "/api/v1/db", as(OTHER))).json();
    expect(listing.items.map((c: { name: string }) => c.name)).not.toContain("secret");

    const query = (headers?: Record<string, string>) =>
      req("POST", "/mcp", {
        body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "db_query", arguments: { site: SR, collection: "secret" } } },
        ...(headers ? { headers } : {}),
      }).then((r) => r.json());
    const denied = await query(OTHER);
    expect(denied.result.isError).toBe(true);
    expect(denied.result.content[0].text).toContain("contributor");
    const allowed = await query();
    expect(allowed.result.isError).toBeFalsy();
    expect(allowed.result.content[0].text).toContain(doc.id);
  });

  test("read: owner refuses a non-owner's socket subscription and acks the owner's", async () => {
    const subscribe = (headers: Record<string, string>) =>
      new Promise<Record<string, any>>((resolve, reject) => {
        const ws = new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, { protocols: ["worlds.v1"], headers: { host: `${S1}.worlds.localhost`, ...headers } } as never);
        const timer = setTimeout(() => reject(new Error("no reply within 3s")), 3000);
        ws.onopen = () => ws.send(JSON.stringify({ op: "sub", id: "r1", kind: "db", collection: "secret", site: SR }));
        ws.onmessage = (m) => {
          const f = JSON.parse(String(m.data));
          if (f.id === "r1" && (f.op === "ack" || f.op === "error")) {
            clearTimeout(timer);
            ws.close();
            resolve(f);
          }
        };
      });
    const refused = await subscribe(OTHER);
    expect(refused.op).toBe("error");
    expect(refused.error.code).toBe("forbidden");
    expect((await subscribe({})).op).toBe("ack");
  });

  test("write: owner and write: token refuse non-owners, and token refuses a cookie owner", async () => {
    expect(await code(await req("POST", "/api/v1/db/locked", { body: { a: 1 }, ...as(OTHER) }))).toBe("forbidden");
    const mine = await req("POST", "/api/v1/db/locked", { body: { a: 1 }, ...as() });
    expect(mine.status).toBe(200);
    const { id } = await mine.json();
    expect(await code(await req("PATCH", `/api/v1/db/locked/${id}`, { body: { a: 2 }, ...as(OTHER) }))).toBe("forbidden");
    expect(await code(await req("POST", `/api/v1/db/locked/${id}/increment`, { body: { field: "a" }, ...as(OTHER) }))).toBe("forbidden");
    expect(await code(await req("DELETE", `/api/v1/db/locked/${id}`, as(OTHER)))).toBe("forbidden");

    expect(await code(await req("POST", "/api/v1/db/keyed", { body: { a: 1 }, ...as() }))).toBe("forbidden");
    expect(await code(await req("POST", "/api/v1/db/keyed", { body: { a: 1 }, ...as(OTHER) }))).toBe("forbidden");
  });

  test("create_only lets a non-owner create but not change; the owner can do both", async () => {
    const theirs = await req("POST", "/api/v1/db/guestbook", { body: { text: "hi" }, ...as(OTHER) });
    expect(theirs.status).toBe(200);
    const { id } = await theirs.json();
    expect(await code(await req("PATCH", `/api/v1/db/guestbook/${id}`, { body: { text: "edited" }, ...as(OTHER) }))).toBe("forbidden");
    expect(await code(await req("PUT", `/api/v1/db/guestbook/${id}`, { body: { text: "edited" }, ...as(OTHER) }))).toBe("forbidden");
    expect(await code(await req("DELETE", `/api/v1/db/guestbook/${id}`, as(OTHER)))).toBe("forbidden");
    expect((await req("PATCH", `/api/v1/db/guestbook/${id}`, { body: { text: "moderated" }, ...as() })).status).toBe(200);
    expect((await (await req("DELETE", `/api/v1/db/guestbook/${id}`, as())).json()).deleted).toBe(true);

    // The exact rule wins over both globs; the shorter glob still governs names only it matches.
    const open = await (await req("POST", "/api/v1/db/guestbook-open", { body: { text: "hi" }, ...as(OTHER) })).json();
    expect((await req("PATCH", `/api/v1/db/guestbook-open/${open.id}`, { body: { text: "edited" }, ...as(OTHER) })).status).toBe(200);
    expect(await code(await req("POST", "/api/v1/db/gx", { body: { a: 1 }, ...as(OTHER) }))).toBe("forbidden");
  });

  test("fields, max_bytes and max_docs each refuse with their own error", async () => {
    const post = (c: string, body: unknown) => req("POST", `/api/v1/db/${c}`, { body, ...as(OTHER) });
    expect(await code(await post("typed", { title: 5 }))).toBe("invalid_request");
    expect(await code(await post("typed", { title: "ok", extra: 1 }))).toBe("invalid_request");
    expect(await code(await post("typed", { title: "x".repeat(21) }))).toBe("invalid_request");
    const markup = await post("typed", { title: "<b>hi</b>" });
    expect(markup.status).toBe(400);
    expect((await markup.json()).error.message).toContain("plain text");
    const ok = await post("typed", { title: "ok", n: 1 });
    expect(ok.status).toBe(200);
    const { id } = await ok.json();
    expect(await code(await req("PATCH", `/api/v1/db/typed/${id}`, { body: { n: -1 }, ...as(OTHER) }))).toBe("invalid_request");
    expect(await code(await req("PUT", `/api/v1/db/typed/${id}`, { body: { nope: 1 }, ...as(OTHER) }))).toBe("invalid_request");
    expect(await code(await req("POST", `/api/v1/db/typed/${id}/increment`, { body: { field: "nope" }, ...as(OTHER) }))).toBe("invalid_request");
    expect((await req("PATCH", `/api/v1/db/typed/${id}`, { body: { title: "fine" }, ...as(OTHER) })).status).toBe(200);

    expect(await code(await post("small", { blob: "x".repeat(100) }))).toBe("invalid_request");
    const small = await (await post("small", { a: "x".repeat(20) })).json();
    expect(await code(await req("PATCH", `/api/v1/db/small/${small.id}`, { body: { b: "y".repeat(30) }, ...as(OTHER) }))).toBe("invalid_request");

    expect((await post("capped", { i: 1 })).status).toBe(200);
    expect((await post("capped", { i: 2 })).status).toBe(200);
    const third = await post("capped", { i: 3 });
    expect(third.status).toBe(429);
    expect(await code(third)).toBe("quota_exceeded");
  });

  test("uploads: only a contributor deletes or replaces; new names follow uploads.write", async () => {
    const put = (site: string, name: string, headers?: Record<string, string>) => {
      return req("POST", `/api/v1/uploads?name=${name}`, { raw: new Blob([name], { type: "text/plain" }), site, ...(headers ? { headers } : {}) });
    };
    expect((await put(SR, "mine.txt")).status).toBe(200);
    expect((await put(SR, "theirs.txt", OTHER)).status).toBe(200);
    expect(await code(await put(SR, "mine.txt", OTHER))).toBe("forbidden");
    expect(await code(await put(SR, "theirs.txt", OTHER))).toBe("forbidden");
    expect(await code(await req("DELETE", "/api/v1/uploads/mine.txt", as(OTHER)))).toBe("forbidden");
    expect((await put(SR, "mine.txt")).status).toBe(200);
    expect((await (await req("DELETE", "/api/v1/uploads/theirs.txt", as())).json()).deleted).toBe(true);

    expect(await code(await put(SU, "new.txt", OTHER))).toBe("forbidden");
    expect((await put(SU, "new.txt")).status).toBe(200);
  });
});

describe("platform surfaces", () => {
  test("sites directory and deploy history", async () => {
    const sites = await (await req("GET", "/api/v1/sites", { site: "home" })).json();
    expect(sites.items.map((s: { name: string }) => s.name)).toContain(S1);
    const hist = await (await req("GET", `/api/v1/sites/${S1}/deploys`, { site: "home" })).json();
    expect(hist.items.length).toBeGreaterThanOrEqual(2);
    expect(hist.items[0].by.handle).toBe("dev");
  });

  test("global deploy feed spans sites and pages by cursor", async () => {
    const all = await (await req("GET", "/api/v1/deploys", { site: "home" })).json();
    expect(all.items.length).toBeGreaterThanOrEqual(2);
    expect(all.items[0].site).toBeTruthy();
    expect(all.items[0].by.handle).toBe("dev");
    // newest first
    const times = all.items.map((d: { at: string }) => new Date(d.at).getTime());
    expect(times).toEqual([...times].sort((a: number, b: number) => b - a));

    const first = await (await req("GET", "/api/v1/deploys?limit=1", { site: "home" })).json();
    expect(first.items.length).toBe(1);
    expect(first.next_cursor).toBeTruthy();
    const second = await (await req("GET", `/api/v1/deploys?limit=1&cursor=${encodeURIComponent(first.next_cursor)}`, { site: "home" })).json();
    expect(second.items.length).toBe(1);
    expect(second.items[0].deploy_id).not.toBe(first.items[0].deploy_id);
  });

  test("universe entries carry seeded layout", async () => {
    const res = await req("GET", "/api/v1/universe", { site: "home" });
    expect(res.headers.get("cache-control")).toBe("private, max-age=30");
    const u = await res.json();
    const t1 = u.items.find((s: { name: string }) => s.name === S1);
    expect(t1.universe.seed).toBeGreaterThan(0);
    expect(t1.universe.pos.length).toBe(3);
  });

  test("llms.txt lists the docs", async () => {
    const txt = await (await req("GET", "/llms.txt", { site: "home" })).text();
    expect(txt).toContain("/docs/quickstart.md");
    expect(txt).toContain("/docs/reference.md");
    // the full dump keeps the reading order: guide before the generated reference
    const full = await (await req("GET", "/llms-full.txt", { site: "home" })).text();
    expect(full.indexOf("<!-- sdk.md -->")).toBeLessThan(full.indexOf("<!-- reference.md -->"));
  });

  test("the generated reference matches the SDK source", async () => {
    const { generate } = await import("../scripts/build-docs");
    const current = await Bun.file(new URL("../docs/reference.md", import.meta.url)).text();
    expect(current).toBe(await generate()); // stale → run `bun run build:docs`
  });

  test("the interactive docs site is served at the reserved docs host", async () => {
    const res = await req("GET", "/", { site: "docs" });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<script src="/worlds.js">');
    expect(html).toContain('href="./style.css"');
    expect((await req("GET", "/app.js", { site: "docs" })).status).toBe(200);
    expect((await req("GET", "/style.css", { site: "docs" })).status).toBe(200);
    expect((await req("GET", "/nope.html", { site: "docs" })).status).toBe(404);
  });

  test("/docs on the homepage redirects to the docs site; the raw markdown stays put", async () => {
    const res = await fetch(`${BASE}/docs`, { headers: { host: "worlds.localhost" }, redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("docs.worlds.localhost");
    const md = await req("GET", "/docs/sdk.md", { site: "home" });
    expect(md.headers.get("content-type")).toContain("text/markdown");
  });

  test("the docs site demonstrates every key on the worlds global", async () => {
    const sdk = await Bun.file(new URL("../sdk/src/index.ts", import.meta.url)).text();
    const literal = sdk.slice(sdk.indexOf("const worlds: any = {"), sdk.indexOf("\n};"));
    const keys = [...literal.matchAll(/^  (\w+)[,:]/gm)].map((m) => m[1]!).filter((k) => k !== "WorldsError" && k !== "site");
    expect(keys).toContain("actors"); // sanity: the parse found the surface
    const html = await Bun.file(new URL("../docsite/index.html", import.meta.url)).text();
    for (const k of keys) expect(html).toContain(`worlds.${k}`);
  });

  test("loaders are served with the contract cache headers", async () => {
    const evergreen = await req("GET", "/worlds.js", { site: "home" });
    expect(evergreen.headers.get("cache-control")).toBe("no-store");
    const pinned = await req("GET", "/v1/worlds.js", { site: "home" });
    expect(pinned.headers.get("cache-control")).toContain("immutable");
  });

  test("visit beacon is always 204", async () => {
    const res = await req("POST", "/api/v1/beacon/visit", { body: { site: S1 } });
    expect(res.status).toBe(204);
  });
});

describe("realtime", () => {
  test("ping is answered with a pong carrying the same id and a server clock", async () => {
    const ws = new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, "worlds.v1");
    const before = Date.now();
    const pong = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no pong within 3s")), 3000);
      ws.onopen = () => ws.send(JSON.stringify({ op: "ping", id: "q1" }));
      ws.onmessage = (m) => {
        const f = JSON.parse(String(m.data));
        if (f.op === "pong") {
          clearTimeout(timer);
          resolve(f);
        }
      };
    });
    ws.close();
    expect(pong.id).toBe("q1");
    expect(typeof pong.at).toBe("number");
    expect(pong.at as number).toBeGreaterThanOrEqual(before);
  });

  test("platform presence spans sites and updates when a socket joins", async () => {
    const watcher = new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, "worlds.v1");
    const frames: any[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no platform frame within 3s")), 3000);
      watcher.onopen = () => watcher.send(JSON.stringify({ op: "sub", id: "pf", kind: "platform" }));
      watcher.onmessage = (m) => {
        const f = JSON.parse(String(m.data));
        if (f.op === "platform") { frames.push(f); clearTimeout(timer); resolve(); }
      };
    });
    // A second socket on a different site must show up as its own row.
    const other = new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, {
      protocols: ["worlds.v1"],
      headers: { host: `${S1}.worlds.localhost` },
    } as never);
    const grew = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("roster never grew")), 3000);
      watcher.onmessage = (m) => {
        const f = JSON.parse(String(m.data));
        if (f.op === "platform" && f.members.some((x: any) => x.site === S1)) { clearTimeout(timer); resolve(f); }
      };
    });
    other.close(); watcher.close();
    expect(frames[0].id).toBe("pf");
    expect(grew.members.some((x: any) => x.site === S1 && x.handle === "dev")).toBe(true);
  });

  test("db subscription receives create events over the socket", async () => {
    const ws = new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, { protocols: ["worlds.v1"], headers: { host: `${S1}.worlds.localhost` } } as never);
    const got: Record<string, unknown>[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no event within 3s")), 3000);
      ws.onopen = () => {
        ws.send(JSON.stringify({ op: "sub", id: "s1", kind: "db", collection: "live" }));
        setTimeout(() => req("POST", "/api/v1/db/live", { body: { ping: 1 }, site: S1 }), 150);
      };
      ws.onmessage = (m) => {
        const f = JSON.parse(String(m.data));
        got.push(f);
        if (f.op === "event") {
          clearTimeout(timer);
          resolve();
        }
      };
    });
    ws.close();
    const ev = got.find((f) => f.op === "event") as { type: string; doc: { data: { ping: number } }; cursor: string };
    expect(ev.type).toBe("create");
    expect(ev.doc.data.ping).toBe(1);
    expect(ev.cursor).toBeTruthy();
  });

  test("channel pub/sub with presence and sender stamp", async () => {
    const a = new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, "worlds.v1");
    const b = new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, "worlds.v1");
    const open = (w: WebSocket) => new Promise<void>((r) => (w.onopen = () => r()));
    await Promise.all([open(a), open(b)]);
    const msg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no msg within 3s")), 3000);
      b.onmessage = (m) => {
        const f = JSON.parse(String(m.data));
        if (f.op === "msg") {
          clearTimeout(timer);
          resolve(f);
        }
      };
      b.send(JSON.stringify({ op: "sub", id: "c1", kind: "channel", channel: "room" }));
      setTimeout(() => {
        a.send(JSON.stringify({ op: "sub", id: "c2", kind: "channel", channel: "room" }));
        setTimeout(() => a.send(JSON.stringify({ op: "pub", id: "p1", channel: "room", payload: { hi: true } })), 100);
      }, 100);
    });
    a.close();
    b.close();
    expect((msg.payload as { hi: boolean }).hi).toBe(true);
    expect((msg.from as { handle: string }).handle).toBe("dev");
  });

  test("a socket cannot exceed the subscription cap", async () => {
    const ws = new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, "worlds.v1");
    const err = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no cap error within 3s")), 3000);
      ws.onmessage = (m) => {
        const f = JSON.parse(String(m.data));
        if (f.op === "error" && /too many subscriptions/.test(String((f.error as { message?: string })?.message))) {
          clearTimeout(timer);
          resolve(f);
        }
      };
      // 0..99 fill the cap (100); the 101st must be rejected.
      ws.onopen = () => {
        for (let i = 0; i <= 100; i++) ws.send(JSON.stringify({ op: "sub", id: `cap${i}`, kind: "channel", channel: `c${i}` }));
      };
    });
    ws.close();
    expect((err.error as { code: string }).code).toBe("invalid_request");
  });
});

describe("realtime actors", () => {
  const mk = () => new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, "worlds.v1");
  const opened = (w: WebSocket) => new Promise<void>((r) => (w.onopen = () => r()));
  const sub = (w: WebSocket, id: string, cid: string, zone: string, ch = "arena") =>
    w.send(JSON.stringify({ op: "sub", id, kind: "actors", channel: ch, zone, cid }));
  const set = (w: WebSocket, cid: string, state: unknown, zone: string, ch = "arena") =>
    w.send(JSON.stringify({ op: "set", id: "set", channel: ch, cid, state, zone }));
  const waitFor = (w: WebSocket, pred: (f: any) => boolean, ms = 3000) =>
    new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("actors frame not seen in time")), ms);
      w.onmessage = (m) => {
        const f = JSON.parse(String(m.data));
        if (pred(f)) { clearTimeout(timer); resolve(f); }
      };
    });

  test("an event with `to` reaches only that member", async () => {
    const a = mk(), b = mk(), c = mk();
    await Promise.all([opened(a), opened(b), opened(c)]);
    sub(a, "a1", "A", "z9", "secret");
    sub(b, "b1", "B", "z9", "secret");
    sub(c, "c1", "C", "z9", "secret");
    await Bun.sleep(120);
    const toB = waitFor(b, (f) => f.op === "actor_event");
    let cGot = false;
    c.onmessage = (m) => { if (JSON.parse(String(m.data)).op === "actor_event") cGot = true; };
    a.send(JSON.stringify({ op: "aevent", id: "aevent", channel: "secret", cid: "A", to: "B", payload: { card: 7 } }));
    const ev = await toB;
    await Bun.sleep(150); // C had every chance to receive it
    a.close(); b.close(); c.close();
    expect(ev.payload.card).toBe(7);
    expect(ev.from.id).toBe("A");
    expect(cGot).toBe(false);
  });

  test("a joiner gets an in-zone last-value snapshot of existing members", async () => {
    const a = mk(), b = mk();
    await Promise.all([opened(a), opened(b)]);
    sub(a, "a1", "A", "z1");
    await Bun.sleep(80);
    set(a, "A", { hp: 7 }, "z1");
    await Bun.sleep(80);
    const snapP = waitFor(b, (f) => f.op === "actors_snapshot");
    sub(b, "b1", "B", "z1");
    const snap = await snapP;
    a.close(); b.close();
    expect(snap.actors.length).toBe(1);
    expect(snap.actors[0].id).toBe("A");
    expect(snap.actors[0].state.hp).toBe(7);
    expect(snap.actors[0].handle).toBe("dev"); // profile-resolved identity, like channels
  });

  test("a set is coalesced and flushed to same-zone peers", async () => {
    const a = mk(), b = mk();
    await Promise.all([opened(a), opened(b)]);
    sub(b, "b1", "B", "z1");
    sub(a, "a1", "A", "z1");
    await Bun.sleep(80);
    const updP = waitFor(b, (f) => f.op === "actors" && f.updates.some((u: any) => u.id === "A"));
    set(a, "A", { n: 1 }, "z1");
    set(a, "A", { n: 5 }, "z1"); // coalesces — only the latest is delivered
    const upd = await updP;
    a.close(); b.close();
    const mine = upd.updates.find((u: any) => u.id === "A");
    expect(mine.state.n).toBe(5);
  });

  test("interest management: updates never cross zones", async () => {
    const a = mk(), c = mk();
    await Promise.all([opened(a), opened(c)]);
    sub(a, "a1", "A", "z1");
    sub(c, "c1", "C", "z2"); // different zone
    await Bun.sleep(80);
    let leaked = false;
    c.onmessage = (m) => {
      const f = JSON.parse(String(m.data));
      if (f.op === "actors" && f.updates.some((u: any) => u.id === "A")) leaked = true;
    };
    set(a, "A", { n: 9 }, "z1");
    await Bun.sleep(400); // several 15Hz flush ticks
    a.close(); c.close();
    expect(leaked).toBe(false);
  });

  test("a disconnect notifies same-zone peers via actors_leave", async () => {
    const a = mk(), b = mk();
    await Promise.all([opened(a), opened(b)]);
    sub(a, "a1", "A", "z1");
    set(a, "A", { x: 1 }, "z1");
    sub(b, "b1", "B", "z1");
    await Bun.sleep(120);
    const leftP = waitFor(b, (f) => f.op === "actors_leave" && (f.ids || []).includes("A"));
    a.close();
    const left = await leftP;
    b.close();
    expect(left.ids).toContain("A");
  });

  test("metadata: setMetadata merges and flushes to in-zone peers", async () => {
    const a = mk(), b = mk();
    await Promise.all([opened(a), opened(b)]);
    sub(b, "b1", "B", "z1");
    sub(a, "a1", "A", "z1");
    await Bun.sleep(80);
    const updP = waitFor(b, (f) => f.op === "actors" && f.updates.some((u: any) => u.id === "A" && u.meta));
    a.send(JSON.stringify({ op: "ameta", id: "ameta", channel: "arena", cid: "A", meta: { team: "red", level: 3 } }));
    const upd = await updP;
    a.close(); b.close();
    const mine = upd.updates.find((u: any) => u.id === "A");
    expect(mine.meta.team).toBe("red");
    expect(mine.meta.level).toBe(3);
  });

  test("metadata: a joiner's snapshot includes existing metadata (even with no state)", async () => {
    const a = mk(), b = mk();
    await Promise.all([opened(a), opened(b)]);
    a.send(JSON.stringify({ op: "sub", id: "a1", kind: "actors", channel: "arena", zone: "z9", cid: "A", meta: { color: "#f00" } }));
    await Bun.sleep(80);
    const snapP = waitFor(b, (f) => f.op === "actors_snapshot");
    sub(b, "b1", "B", "z9");
    const snap = await snapP;
    a.close(); b.close();
    const ra = snap.actors.find((x: any) => x.id === "A");
    expect(ra).toBeTruthy();
    expect(ra.meta.color).toBe("#f00");
  });

  test("events: send() reaches same-zone peers but never crosses zones", async () => {
    const a = mk(), b = mk(), c = mk();
    await Promise.all([opened(a), opened(b), opened(c)]);
    sub(a, "a1", "A", "z1");
    sub(b, "b1", "B", "z1");
    sub(c, "c1", "C", "z2"); // different zone
    await Bun.sleep(80);
    let cGot = false;
    c.onmessage = (m) => { if (JSON.parse(String(m.data)).op === "actor_event") cGot = true; };
    const evP = waitFor(b, (f) => f.op === "actor_event" && f.from.id === "A");
    a.send(JSON.stringify({ op: "aevent", id: "aevent", channel: "arena", cid: "A", payload: { t: "horn", n: 7 } }));
    const ev = await evP;
    await Bun.sleep(250); // give any cross-zone leak time to (not) arrive
    a.close(); b.close(); c.close();
    expect(ev.payload.t).toBe("horn");
    expect(ev.payload.n).toBe(7);
    expect(ev.from.handle).toBe("dev");
    expect(cGot).toBe(false);
  });

  test("observer: sees the zone but stays invisible to peers (and can't write)", async () => {
    const a = mk(), o = mk();
    await Promise.all([opened(a), opened(o)]);
    sub(a, "a1", "A", "z1");
    set(a, "A", { x: 1 }, "z1");
    await Bun.sleep(80);
    let aSawO = false;
    a.onmessage = (m) => {
      const f = JSON.parse(String(m.data));
      if ((f.op === "actors" || f.op === "actors_snapshot") && JSON.stringify(f).includes('"O"')) aSawO = true;
    };
    const snapP = waitFor(o, (f) => f.op === "actors_snapshot");
    o.send(JSON.stringify({ op: "sub", id: "o1", kind: "actors", channel: "arena", zone: "z1", cid: "O", observer: true }));
    const snap = await snapP;
    o.send(JSON.stringify({ op: "set", id: "set", channel: "arena", cid: "O", state: { x: 9 }, zone: "z1" })); // ignored
    await Bun.sleep(250);
    a.close(); o.close();
    expect(snap.actors.some((x: any) => x.id === "A")).toBe(true); // observer sees the zone
    expect(aSawO).toBe(false); // peers never see the observer, even after it tries to set
  });
});

describe("mcp", () => {
  const rpc = (method: string, params: unknown, id: number | null = 1) =>
    req("POST", "/mcp", { body: { jsonrpc: "2.0", id, method, params } });

  test("initialize + tools/list expose the tool set", async () => {
    const init = await (await rpc("initialize", { protocolVersion: "2025-06-18" })).json();
    expect(init.result.serverInfo.name).toBe("worlds");
    expect(init.result.capabilities.tools).toBeDefined();

    const list = await (await rpc("tools/list", {})).json();
    const names = list.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["deploy_site", "delete_site", "list_sites", "get_site", "my_sites", "db_query", "read_docs", "search_docs"]),
    );
  });

  test("tools/call read_docs lists the doc pages", async () => {
    const r = await (await rpc("tools/call", { name: "read_docs", arguments: {} })).json();
    expect(r.result.content[0].text).toContain("sdk");
  });

  test("tools/call deploy_site makes the site live", async () => {
    const site = `${S1}-mcp`;
    const r = await (await rpc("tools/call", { name: "deploy_site", arguments: { name: site, files: { "index.html": `<h1>${site}</h1>` } } })).json();
    expect(r.result.isError).toBeFalsy();
    expect(r.result.content[0].text).toContain(site);
    const page = await req("GET", "/", { site });
    expect(await page.text()).toContain(site);
  });

  test("tools/call deploy_site carries binary files as base64", async () => {
    const site = `${S1}-mcp-bin`;
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    const files = { "index.html": "<h1>bin</h1>", "data.bin": { base64: Buffer.from(bytes).toString("base64") } };
    const r = await (await rpc("tools/call", { name: "deploy_site", arguments: { name: site, files } })).json();
    expect(r.result.isError).toBeFalsy();
    expect(new Uint8Array(await (await req("GET", "/data.bin", { site })).arrayBuffer())).toEqual(bytes);
  });

  test("tools/call delete_site removes a site the caller owns", async () => {
    const site = `${S1}-mcp-gone`;
    expect((await deploy(site)).status).toBe(200);
    const r = await (await rpc("tools/call", { name: "delete_site", arguments: { name: site } })).json();
    expect(r.result.isError).toBeFalsy();
    expect(r.result.content[0].text).toContain('"deleted": true');
    expect((await req("GET", "/", { site })).status).toBe(404);
  });

  test("tools/call surfaces errors as isError, reserved names included", async () => {
    const r = await (await rpc("tools/call", { name: "deploy_site", arguments: { name: "api", files: { "index.html": "x" } } })).json();
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toContain("reserved");
  });

  test("notifications get a 202 with no body", async () => {
    const res = await req("POST", "/mcp", { body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    expect(res.status).toBe(202);
  });
});

describe("profiles", () => {
  const ACE = "ace@example.com";
  const NEW_HANDLE = `pilot-${RUN}`;
  const as = (email: string) => ({ "x-auth-request-email": email });

  test("setting a custom handle + name is reflected in me()", async () => {
    const put = await req("PUT", "/api/v1/me", { body: { handle: NEW_HANDLE, name: "Ace Pilot" }, headers: as(ACE) });
    expect(put.status).toBe(200);
    const me = await (await req("GET", "/api/v1/me", { headers: as(ACE) })).json();
    expect(me.handle).toBe(NEW_HANDLE);
    expect(me.name).toBe("Ace Pilot");
    expect(me.avatar_url).toBeTruthy();
  });

  test("the canonical /@handle redirects to the custom one", async () => {
    const canon = await (await req("GET", "/api/v1/creators/ace")).json();
    expect(canon.redirect_to).toBe(NEW_HANDLE);
    const custom = await (await req("GET", `/api/v1/creators/${NEW_HANDLE}`)).json();
    expect(custom.handle).toBe(NEW_HANDLE);
    expect(custom.redirect_to).toBeNull();
  });

  test("a taken handle is a conflict", async () => {
    const res = await req("PUT", "/api/v1/me", { body: { handle: NEW_HANDLE }, headers: as("rival@example.com") });
    expect((await res.json()).error.code).toBe("conflict");
  });

  test("reserved + malformed handles are rejected", async () => {
    expect((await (await req("PUT", "/api/v1/me", { body: { handle: "api" }, headers: as(ACE) })).json()).error.code).toBe("invalid_request");
    expect((await (await req("PUT", "/api/v1/me", { body: { handle: "Nope!" }, headers: as(ACE) })).json()).error.code).toBe("invalid_request");
  });

  test("/@<handle> serves the profile page shell", async () => {
    const res = await req("GET", `/@${NEW_HANDLE}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") || "").toContain("text/html");
    const html = await res.text();
    expect(html).toContain("/api/v1/creators/"); // the client fetches the creator API
  });
});

describe("auth (google mode)", () => {
  const GPORT = 9100 + Math.floor(Math.random() * 400);
  const GBASE = `http://localhost:${GPORT}`;
  const SECRET = "test-session-secret";
  let gproc: ReturnType<typeof Bun.spawn>;
  let gdir: string;

  function session(email: string): string {
    return `world_session=${sealAs(SECRET, "session", { email, name: "Tester", picture: "", exp: Date.now() + 3_600_000 })}`;
  }

  beforeAll(async () => {
    gdir = await mkdtemp(join(tmpdir(), "world-gauth-"));
    gproc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, WORLDS_PORT: String(GPORT), WORLDS_DATA_DIR: gdir, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret", WORLDS_PUBLIC_ORIGIN: GBASE, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0" },
      stdout: "ignore",
      stderr: "ignore",
    });
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${GBASE}/healthz`)).ok) break; } catch { /* not up yet */ }
      await Bun.sleep(100);
    }
  });
  afterAll(async () => { gproc?.kill(); await rm(gdir, { recursive: true, force: true }); });

  test("healthz is exempt from the wall", async () => {
    expect((await fetch(`${GBASE}/healthz`)).status).toBe(200);
  });
  test("unauthenticated HTML navigation redirects to sign-in", async () => {
    const res = await fetch(`${GBASE}/`, { headers: { accept: "text/html" }, redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/auth/login");
  });
  test("unauthenticated API call is 401", async () => {
    expect((await fetch(`${GBASE}/api/v1/me`)).status).toBe(401);
  });
  test("/auth/login redirects to Google", async () => {
    const res = await fetch(`${GBASE}/auth/login`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("accounts.google.com");
  });
  test("a validly signed session authenticates", async () => {
    const res = await fetch(`${GBASE}/api/v1/me`, { headers: { cookie: session("tester@example.com") } });
    expect(res.status).toBe(200);
    const me = await res.json();
    expect(me.email).toBe("tester@example.com");
    expect(me.handle).toBe("tester");
  });
  test("the screenshot session can sign in but never deploy", async () => {
    const snap = `world_snapshot=${sealAs(SECRET, "snapshot", { email: "snapshot@worlds.local", name: "Snapshot", picture: "", exp: Date.now() + 60_000 })}`;
    expect((await (await fetch(`${GBASE}/api/v1/me`, { headers: { cookie: snap } })).json()).email).toBe("snapshot@worlds.local");
    const body = await bundle({ "index.html": "<h1>snap</h1>" });
    const res = await fetch(`${GBASE}/api/v1/deploy?site=snap-${RUN}`, { method: "POST", headers: { cookie: snap, "x-worlds-csrf": "1" }, body });
    expect(res.status).toBe(403);
  });
  test("a tampered session is rejected", async () => {
    const res = await fetch(`${GBASE}/api/v1/me`, { headers: { cookie: `${session("tester@example.com")}TAMPER` } });
    expect(res.status).toBe(401);
  });
  test("subdomain mode scopes the session cookie to the base domain", async () => {
    const res = await fetch(`${GBASE}/auth/logout`, { method: "POST", redirect: "manual" });
    expect(res.headers.get("set-cookie")).toContain("Domain=.worlds.localhost");
  });
  test("a valid session is found behind a stale cookie of the same name", async () => {
    const stale = sealAs("an-old-secret", "session", { email: "x@example.com", exp: Date.now() + 3_600_000 });
    const res = await fetch(`${GBASE}/api/v1/me`, { headers: { cookie: `world_session=${stale}; ${session("tester@example.com")}` } });
    expect(res.status).toBe(200);
  });
  test("an unknown host is 404, its health checks are not", async () => {
    const res = await fetch(`${GBASE}/`, { headers: { host: "evil.example", accept: "text/html", cookie: session("tester@example.com") }, redirect: "manual" });
    expect(res.status).toBe(404);
    expect((await fetch(`${GBASE}/healthz`, { headers: { host: "evil.example" } })).status).toBe(200);
    // subdomains of the base domain are sites in subdomain mode
    const sub = await fetch(`${GBASE}/api/v1/me`, { headers: { host: "a-site.worlds.localhost", cookie: session("tester@example.com") } });
    expect(sub.status).toBe(200);
  });
});

describe("auth (google GIS mode — client id, no secret)", () => {
  const GPORT = 9500 + Math.floor(Math.random() * 80);
  const GBASE = `http://localhost:${GPORT}`;
  let gproc: ReturnType<typeof Bun.spawn>;
  let gdir: string;

  beforeAll(async () => {
    gdir = await mkdtemp(join(tmpdir(), "world-gis-"));
    gproc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, WORLDS_PORT: String(GPORT), WORLDS_DATA_DIR: gdir, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_SESSION_SECRET: "gis-secret", GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", WORLDS_PUBLIC_ORIGIN: GBASE, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0" },
      stdout: "ignore",
      stderr: "ignore",
    });
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${GBASE}/healthz`)).ok) break; } catch { /* not up yet */ }
      await Bun.sleep(100);
    }
  });
  afterAll(async () => { gproc?.kill(); await rm(gdir, { recursive: true, force: true }); });

  test("/auth/login serves the GIS sign-in page (no Google redirect)", async () => {
    const res = await fetch(`${GBASE}/auth/login`, { redirect: "manual" });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("accounts.google.com/gsi/client");
    expect(html).toContain('data-client_id="test-client.apps.googleusercontent.com"');
  });
  test("/auth/google with no credential is 400", async () => {
    const res = await fetch(`${GBASE}/auth/google`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(400);
  });
  test("/auth/google with a garbage credential is rejected (401)", async () => {
    const res = await fetch(`${GBASE}/auth/google`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential: "not.a.jwt" }) });
    expect(res.status).toBe(401);
  });
  test("a return target cannot break out of the page's inline script", async () => {
    const rd = "/</script><script>globalThis.pwned=1</script>";
    const html = await (await fetch(`${GBASE}/auth/login?rd=${encodeURIComponent(rd)}`)).text();
    expect(html).not.toContain("</script><script>");
    expect(html).not.toContain("<script>globalThis");
  });
  test("a protocol-relative return target falls back to /", async () => {
    const html = await (await fetch(`${GBASE}/auth/login?rd=${encodeURIComponent("//evil.example")}`)).text();
    expect(html).toContain('const RD = "/"');
    expect(html).not.toContain("evil.example");
  });
  test("a malformed session cookie is ignored, not a 500", async () => {
    const res = await fetch(`${GBASE}/healthz`, { headers: { cookie: "world_session=%" } });
    expect(res.status).toBe(200);
  });
});

describe("path routing (WORLDS_ROUTING=path)", () => {
  const PPORT = 9600 + Math.floor(Math.random() * 300);
  const PB = `http://localhost:${PPORT}`;
  const SITE = `${S1}-p`;
  let pproc: ReturnType<typeof Bun.spawn>;
  let pdir: string;

  beforeAll(async () => {
    pdir = await mkdtemp(join(tmpdir(), "worlds-path-"));
    pproc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, WORLDS_PORT: String(PPORT), WORLDS_DATA_DIR: pdir, WORLDS_DEV: "1", WORLDS_ROUTING: "path", WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0" },
      stdout: "ignore",
      stderr: "ignore",
    });
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${PB}/healthz`)).ok) break; } catch { /* booting */ }
      await Bun.sleep(100);
    }
    const body = await bundle({ "index.html": `<h1>path ${SITE}</h1>` });
    await fetch(`${PB}/api/v1/deploy?site=${SITE}`, { method: "POST", headers: { "x-worlds-csrf": "1" }, body });
  });
  afterAll(async () => { pproc?.kill(); await rm(pdir, { recursive: true, force: true }); });

  test("the bundled docs site is served at /app/docs/ and /docs redirects there", async () => {
    const res = await fetch(`${PB}/app/docs/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<script src="/worlds.js">');
    expect((await fetch(`${PB}/app/docs/app.js`)).status).toBe(200);
    const redirect = await fetch(`${PB}/docs`, { redirect: "manual" });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/app/docs/");
  });

  test("site is served at /app/<name>/", async () => {
    const res = await fetch(`${PB}/app/${SITE}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`path ${SITE}`);
  });
  test("/app/<name> redirects to the trailing slash", async () => {
    const res = await fetch(`${PB}/app/${SITE}`, { redirect: "manual" });
    expect(res.status).toBe(308);
  });
  test("siteUrl is path-based", async () => {
    const s = await (await fetch(`${PB}/api/v1/sites/${SITE}`)).json();
    expect(s.url).toContain(`/app/${SITE}`);
  });
  test("db is scoped by the x-worlds-site header (not Host)", async () => {
    await fetch(`${PB}/api/v1/db/notes`, { method: "POST", headers: { "x-worlds-csrf": "1", "x-worlds-site": SITE, "content-type": "application/json" }, body: JSON.stringify({ v: 1 }) });
    const mine = await (await fetch(`${PB}/api/v1/db/notes`, { headers: { "x-worlds-site": SITE } })).json();
    expect(mine.items.length).toBe(1);
    const home = await (await fetch(`${PB}/api/v1/db/notes`)).json(); // no header → home
    expect(home.items.length).toBe(0);
  });

  test("a visit is credited to the site named in the beacon", async () => {
    // Every site shares one hostname here, so the site can only come from the body —
    // and it has to reach the right row rather than the apex's.
    const before = (await (await fetch(`${PB}/api/v1/sites/${SITE}`)).json()).visits_30d;
    await fetch(`${PB}/api/v1/beacon/visit`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ site: SITE }),
    });
    const after = (await (await fetch(`${PB}/api/v1/sites/${SITE}`)).json()).visits_30d;
    expect(after).toBe(before + 1);
  });

  test("a page never takes its site from ?site= or x-worlds-site", async () => {
    const evil = "<svg onload=alert(1)>";
    const viaQuery = await fetch(`${PB}/x?site=${encodeURIComponent(evil)}`);
    expect(viaQuery.status).toBe(404);
    expect(await viaQuery.text()).not.toContain("<svg");
    const viaHeader = await fetch(`${PB}/x`, { headers: { "x-worlds-site": evil } });
    expect(viaHeader.status).toBe(404);
    expect(await viaHeader.text()).not.toContain("<svg");
    // naming a real site still serves the homepage, not that site's files
    expect(await (await fetch(`${PB}/?site=${SITE}`)).text()).not.toContain(`path ${SITE}`);
    expect(await (await fetch(`${PB}/`, { headers: { "x-worlds-site": SITE } })).text()).not.toContain(`path ${SITE}`);
  });
  test("an invalid /app/<site> name is a 404 with the name escaped", async () => {
    const res = await fetch(`${PB}/app/Bad'Name"/`);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).not.toContain(`Bad'Name"`);
  });

  test("uploads round-trip on the shared origin", async () => {
    const put = await (await fetch(`${PB}/api/v1/uploads?name=p.txt`, {
      method: "POST", headers: { "x-worlds-csrf": "1", "x-worlds-site": SITE }, body: new Blob(["path bytes"], { type: "text/plain" }),
    })).json();
    expect(put.url).toBe(`/u/${SITE}/p.txt`);
    expect(await (await fetch(`${PB}${put.url}`)).text()).toBe("path bytes");
  });
});

describe("security (google + path routing, the prod shape)", () => {
  const SPORT = 9900 + Math.floor(Math.random() * 90);
  const SB = `http://localhost:${SPORT}`;
  const HOST = "worlds.example.test";
  const OWN = `https://${HOST}`;
  const EVIL = "https://evil.example.test";
  const SECRET = "sec-secret";
  const SITE = `${S1}-sec`;
  let sproc: ReturnType<typeof Bun.spawn>;
  let sdir: string;

  const exp = () => Date.now() + 3_600_000;
  const cookie = (email = "tester@example.com") =>
    `__Host-world_session=${sealAs(SECRET, "session", { email, name: "Tester", picture: "", exp: exp() })}`;
  const at = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    fetch(`${SB}${path}`, { redirect: "manual", ...init, headers: { host: HOST, ...(init.headers ?? {}) } });
  const rpc = (headers: Record<string, string>, body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })) =>
    at("/mcp", { method: "POST", headers: { cookie: cookie(), ...headers }, body });

  function wsOpens(headers: Record<string, string>): Promise<boolean> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${SPORT}/api/v1/socket`, { protocols: ["worlds.v1"], headers } as never);
      const done = (v: boolean) => { clearTimeout(timer); resolve(v); };
      const timer = setTimeout(() => { ws.close(); resolve(false); }, 3000);
      ws.onopen = () => { done(true); ws.close(); };
      ws.onerror = () => done(false);
      ws.onclose = () => done(false);
    });
  }

  beforeAll(async () => {
    sdir = await mkdtemp(join(tmpdir(), "worlds-sec-"));
    sproc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, WORLDS_PORT: String(SPORT), WORLDS_DATA_DIR: sdir, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_ROUTING: "path",
             WORLDS_BASE_DOMAIN: HOST, WORLDS_PUBLIC_ORIGIN: OWN, WORLDS_SESSION_SECRET: SECRET,
             GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret",
             WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0" },
      stdout: "ignore",
      stderr: "ignore",
    });
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${SB}/healthz`)).ok) break; } catch { /* booting */ }
      await Bun.sleep(100);
    }
    const body = await bundle({ "index.html": `<h1>secret ${SITE}</h1>` });
    const res = await at(`/api/v1/deploy?site=${SITE}`, { method: "POST", headers: { cookie: cookie(), "x-worlds-csrf": "1" }, body });
    if (res.status !== 200) throw new Error(`deploy failed: ${res.status} ${await res.text()}`);
  });
  afterAll(async () => { sproc?.kill(); await rm(sdir, { recursive: true, force: true }); });

  test("a session serves the site; no cookie bounces to sign-in", async () => {
    expect(await (await at(`/app/${SITE}/`, { headers: { cookie: cookie() } })).text()).toContain(`secret ${SITE}`);
    const anon = await at(`/app/${SITE}/`, { headers: { accept: "text/html" } });
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toContain("/auth/login");
  });

  async function rejectedAsSession(token: string) {
    const page = await at(`/app/${SITE}/`, { headers: { cookie: `__Host-world_session=${token}`, accept: "text/html" } });
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toContain("/auth/login");
    expect(await page.text()).not.toContain(SITE);
    expect((await at("/api/v1/me", { headers: { cookie: `__Host-world_session=${token}` } })).status).toBe(401);
  }

  test("a sign-in state token is not a session", async () => {
    const login = await at("/auth/login?rd=/");
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    expect(state).toBeTruthy();
    await rejectedAsSession(state);
  });
  test("a render token is not a session", async () => {
    await rejectedAsSession(sealAs(SECRET, "render", { render: true, exp: exp() }));
  });
  test("a token sealed for another type with a session's fields is not a session", async () => {
    await rejectedAsSession(sealAs(SECRET, "state", { email: "tester@example.com", name: "", picture: "", rd: "/", exp: exp() }));
  });
  test("a session token without an email is not a session", async () => {
    await rejectedAsSession(sealAs(SECRET, "session", { email: 42, exp: exp() }));
  });

  test("the screenshot render token still yields a snapshot session, only under its own cookie", async () => {
    const render = sealAs(SECRET, "render", { render: true, site: SITE, exp: exp() });
    const hop = await fetch(`${SB}/app/${SITE}/?__render=${render}`, { redirect: "manual" }); // Host: localhost, like the worker
    expect(hop.status).toBe(302);
    const set = hop.headers.get("set-cookie")!;
    expect(set).not.toContain("Domain=");
    const snap = set.split(";")[0]!;
    const [name, value] = [snap.slice(0, snap.indexOf("=")), snap.slice(snap.indexOf("=") + 1)];
    expect(name).not.toBe("world_session");

    const page = await fetch(`${SB}/app/${SITE}/`, { headers: { cookie: snap } });
    expect(await page.text()).toContain(`secret ${SITE}`);
    const me = await (await fetch(`${SB}/api/v1/me`, { headers: { cookie: snap } })).json();
    expect(me.email).toBe("snapshot@worlds.local");
    // the site's own JS runs in that browser, so the session can look but never write
    const write = await fetch(`${SB}/api/v1/db/shots`, {
      method: "POST",
      headers: { cookie: snap, "x-worlds-csrf": "1", "x-worlds-site": SITE, "content-type": "application/json" },
      body: JSON.stringify({ ok: 1 }),
    });
    expect(write.status).toBe(403);
    const mcp = await fetch(`${SB}/mcp`, {
      method: "POST",
      headers: { cookie: snap, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcp.status).toBe(403);
    expect(await wsOpens({ cookie: snap })).toBe(false);
    expect(await wsOpens({ cookie: snap, origin: SB })).toBe(false);

    await rejectedAsSession(value);
  });

  test("the path-mode session cookie is host-only, and logout needs a POST", async () => {
    expect((await at("/auth/logout")).status).toBe(405);
    const res = await at("/auth/logout", { method: "POST" });
    const set = res.headers.get("set-cookie")!;
    expect(set).toContain("__Host-world_session=");
    expect(set).not.toContain("Domain=");
    expect((await at("/auth/logout", { method: "POST", headers: { origin: EVIL } })).status).toBe(403);
  });

  test("a sign-in return target never leaves the platform or runs script", async () => {
    // code flow: the return target rides in the sealed state, whose payload is plain base64url JSON
    const rdOf = async (rd: string) => {
      const loc = (await at(`/auth/login?rd=${encodeURIComponent(rd)}`)).headers.get("location")!;
      const state = new URL(loc).searchParams.get("state")!;
      return JSON.parse(Buffer.from(state.slice(0, state.lastIndexOf(".")), "base64url").toString()).rd as string;
    };
    expect(await rdOf(`javascript://${HOST}/%0aalert(document.domain)`)).toBe("/");
    expect(await rdOf("/\t/evil.example/pwn")).toBe("/");
    expect(await rdOf("/\n/evil.example")).toBe("/");
    expect(await rdOf("/\\evil.example")).toBe("/");
    expect(await rdOf("//evil.example")).toBe("/");
    expect(await rdOf(`https://x.${HOST}/`)).toBe("/");
    expect(await rdOf(`${OWN}/app/${SITE}/?a=1`)).toBe(`${OWN}/app/${SITE}/?a=1`);
    expect(await rdOf("/app/x/#y")).toBe("/app/x/#y");
  });

  test("home is read-only to users", async () => {
    const res = await at("/api/v1/db/sites", {
      method: "POST",
      headers: { cookie: cookie(), origin: OWN, "x-worlds-csrf": "1", "x-worlds-site": "home", "content-type": "application/json" },
      body: JSON.stringify({ name: "fake" }),
    });
    expect(res.status).toBe(403);
  });

  test("an unknown host is 404, its health checks are not", async () => {
    expect((await at("/", { headers: { host: "evil.example", cookie: cookie() } })).status).toBe(404);
    expect((await at("/api/v1/me", { headers: { host: `x.${HOST}`, cookie: cookie() } })).status).toBe(404);
    expect((await at("/auth/login", { headers: { host: "evil.example" } })).status).toBe(404);
    expect((await at("/healthz", { headers: { host: "evil.example" } })).status).toBe(200);
    expect((await at("/readyz", { headers: { host: "evil.example" } })).status).toBe(200);
    expect((await at("/api/v1/me", { headers: { host: `${HOST.toUpperCase()}.:443`, cookie: cookie() } })).status).toBe(200);
  });

  test("a socket upgrade from a foreign Origin is refused", async () => {
    expect(await wsOpens({ host: HOST, cookie: cookie(), origin: "https://evil.enzomaruffa.dev" })).toBe(false);
    expect((await at("/api/v1/socket", { headers: { cookie: cookie(), origin: EVIL } })).status).toBe(403);
    expect(await wsOpens({ host: HOST, cookie: cookie(), origin: OWN })).toBe(true);
    expect(await wsOpens({ host: HOST, cookie: cookie() })).toBe(true);
  });

  test("/mcp refuses a foreign Origin and a non-JSON body", async () => {
    expect((await rpc({ origin: EVIL, "content-type": "application/json" })).status).toBe(403);
    const deploy = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "deploy_site", arguments: { name: `${SITE}-csrf`, files: { "index.html": "pwned" } } } });
    const plain = await rpc({ "content-type": "text/plain" }, deploy);
    expect([403, 415]).toContain(plain.status);
    expect((await at(`/app/${SITE}-csrf/`, { headers: { cookie: cookie() } })).status).toBe(404);
    const ok = await rpc({ origin: OWN, "content-type": "application/json" });
    expect(ok.status).toBe(200);
    expect((await ok.json()).result.tools.length).toBeGreaterThan(0);
    expect((await rpc({ "content-type": "application/json; charset=utf-8" })).status).toBe(200);
  });

  test("API writes refuse a foreign Origin; the SDK-shaped call works", async () => {
    const write = (origin: string) => at("/api/v1/db/x", {
      method: "POST",
      headers: { cookie: cookie(), origin, "x-worlds-csrf": "1", "x-worlds-site": SITE, "content-type": "application/json" },
      body: JSON.stringify({ v: 1 }),
    });
    const evil = await write(EVIL);
    expect(evil.status).toBe(403);
    expect((await evil.json()).error.code).toBe("forbidden");
    expect((await write("null")).status).toBe(403);
    expect((await write(OWN)).status).toBe(200);
    const list = await (await at("/api/v1/db/x", { headers: { cookie: cookie(), "x-worlds-site": SITE } })).json();
    expect(list.items.length).toBe(1);
  });

  test("a cross-site sign-in post is refused, a same-origin one reaches the handler", async () => {
    const post = (origin: string) =>
      at("/auth/google", { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
    expect((await post("https://evil.enzomaruffa.dev")).status).toBe(403);
    expect((await post(OWN)).status).toBe(400);
  });
});

describe("worlds.doc", () => {
  const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
  const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

  // A socket client holding a Y.Doc wired the way sdk/src/doc.ts wires it.
  async function client(docName: string, headers: Record<string, string> = {}, site = S1) {
    const ws = new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, {
      protocols: ["worlds.v1"],
      headers: { host: `${site}.worlds.localhost`, ...headers },
    } as never);
    let ydoc = new Y.Doc();
    let epoch = 0;
    const frames: any[] = [];
    const waiters: ((f: any) => void)[] = [];
    // Local edits go straight to the server, like `ydoc.on("update") → doc.send`.
    const relay = (u: Uint8Array, origin: unknown) => {
      if (origin === "server") return;
      ws.send(JSON.stringify({ op: "doc_update", id: "d1", epoch, update: b64(u) }));
    };
    // A state frame replaces the local document — the server's copy is the document.
    const install = (state: string) => {
      ydoc.destroy();
      ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, unb64(state), "server");
      ydoc.on("update", relay);
    };
    ws.onmessage = (m) => {
      const f = JSON.parse(String(m.data));
      frames.push(f);
      if (f.op === "doc_state" || f.op === "doc_reset" || f.op === "doc_rejected") {
        epoch = f.epoch;
        install(f.state);
      } else if (f.op === "doc_update") {
        Y.applyUpdate(ydoc, unb64(f.update), "server");
      }
      for (const w of waiters.splice(0)) w(f);
    };
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ op: "sub", id: "d1", kind: "doc", doc: docName }));
    await next((f) => f.op === "doc_state");
    function next(pred: (f: any) => boolean, ms = 3000): Promise<any> {
      const hit = frames.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("no frame matched in time")), ms);
        const w = (f: any) => {
          if (pred(f)) {
            clearTimeout(t);
            resolve(f);
          } else waiters.push(w);
        };
        waiters.push(w);
      });
    }
    return {
      ws, frames, next,
      get ydoc() { return ydoc; },
      text: () => ydoc.get("root", Y.XmlText).toString(),
      type: (s: string) => ydoc.get("root", Y.XmlText).insert(ydoc.get("root", Y.XmlText).length, s),
      set epoch(e: number) { epoch = e; },
      get epoch() { return epoch; },
      close: () => ws.close(),
    };
  }

  test("two clients converge, the sender is acked, both see the committed update", async () => {
    const a = await client("plan-a");
    const b = await client("plan-a");
    expect(a.frames[0].op).toBe("doc_state");
    a.type("hello");
    const ack = await a.next((f) => f.op === "doc_ack");
    expect(ack.seq).toBe(1);
    await b.next((f) => f.op === "doc_update" && f.seq === 1);
    expect(b.text()).toBe("hello");
    b.type(" world");
    await a.next((f) => f.op === "doc_update" && f.seq === 2);
    expect(a.text()).toBe("hello world");
    expect(b.text()).toBe("hello world");
    a.close();
    b.close();
  });

  test("an update sent right behind the sub frame is committed, not refused", async () => {
    // A reconnecting client replays its subscription and its queued edits back-to-back; the
    // subscription must exist for the update even while the room is still being opened.
    const ws = new WebSocket(`ws://localhost:${PORT}/api/v1/socket`, { protocols: ["worlds.v1"], headers: { host: `${S1}.worlds.localhost` } } as never);
    const frames: any[] = [];
    ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
    await new Promise((r) => (ws.onopen = r));
    const d = new Y.Doc();
    d.get("root", Y.XmlText).insert(0, "raced");
    ws.send(JSON.stringify({ op: "sub", id: "r1", kind: "doc", doc: "plan-race" }));
    ws.send(JSON.stringify({ op: "doc_update", id: "r1", epoch: 1, update: b64(Y.encodeStateAsUpdate(d)) }));
    const deadline = Date.now() + 3000;
    while (!frames.some((f) => f.op === "doc_ack") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(frames.some((f) => f.op === "error")).toBe(false);
    expect(frames.some((f) => f.op === "doc_ack" && f.seq === 1)).toBe(true);
    const got = await (await req("GET", "/api/v1/docs/plan-race")).json();
    const check = new Y.Doc();
    Y.applyUpdate(check, unb64(got.state));
    expect(check.get("root", Y.XmlText).toString()).toBe("raced");
    ws.close();
  });

  test("the HTTP surface reads the same state and another caller can append", async () => {
    const a = await client("plan-http");
    a.type("via socket");
    await a.next((f) => f.op === "doc_ack");
    const got = await (await req("GET", "/api/v1/docs/plan-http")).json();
    expect(got.epoch).toBe(1);
    expect(got.seq).toBe(1);
    const d = new Y.Doc();
    Y.applyUpdate(d, unb64(got.state));
    expect(d.get("root", Y.XmlText).toString()).toBe("via socket");

    // a service (no browser) appends through HTTP; the socket client sees it
    d.get("root", Y.XmlText).insert(d.get("root", Y.XmlText).length, " + service");
    const update = Y.encodeStateAsUpdate(d, Y.encodeStateVectorFromUpdate(unb64(got.state)));
    const posted = await req("POST", "/api/v1/docs/plan-http/updates", { body: { epoch: 1, update: b64(update) }, headers: { "x-auth-request-email": "bob@localhost" } });
    expect(posted.status).toBe(200);
    expect((await posted.json()).seq).toBe(2);
    await a.next((f) => f.op === "doc_update" && f.seq === 2);
    expect(a.text()).toBe("via socket + service");

    const tail = await (await req("GET", "/api/v1/docs/plan-http/updates?epoch=1&since=1")).json();
    expect(tail.updates.length).toBe(1);
    const listed = await (await req("GET", "/api/v1/docs")).json();
    expect(listed.items.map((d: any) => d.name)).toContain("plan-http");

    // deleting frees the name: the socket subscriber is told, a fresh read starts over
    const del = await req("DELETE", "/api/v1/docs/plan-http");
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ deleted: true });
    await a.next((f) => f.op === "error" && f.error?.code === "not_found");
    const fresh = await (await req("GET", "/api/v1/docs/plan-http")).json();
    expect(fresh.seq).toBe(0);
    expect((await (await req("GET", "/api/v1/docs")).json()).items.map((d: any) => d.name)).toContain("plan-http");
    a.close();
  });

  test("an oversized update is refused with the frozen error shape", async () => {
    const a = await client("plan-big");
    const d = new Y.Doc();
    d.get("root", Y.XmlText).insert(0, "x".repeat(600 * 1024));
    a.ws.send(JSON.stringify({ op: "doc_update", id: "d1", epoch: 1, update: b64(Y.encodeStateAsUpdate(d)) }));
    const err = await a.next((f) => f.op === "error");
    expect(err.error.code).toBe("payload_too_large");
    a.close();
  });

  test("a stale epoch gets a reset with the current state; garbage gets rejected", async () => {
    const a = await client("plan-stale");
    a.type("real");
    await a.next((f) => f.op === "doc_ack");
    a.ws.send(JSON.stringify({ op: "doc_update", id: "d1", epoch: 41, update: b64(new Uint8Array([0, 0])) }));
    const reset = await a.next((f) => f.op === "doc_reset");
    expect(reset.epoch).toBe(1);
    expect(a.text()).toBe("real");
    a.ws.send(JSON.stringify({ op: "doc_update", id: "d1", epoch: 1, update: b64(new Uint8Array([7, 7, 7])) }));
    const rejected = await a.next((f) => f.op === "doc_rejected");
    expect(rejected.reason).toContain("not a valid Yjs update");
    expect(a.text()).toBe("real");
    a.close();
  });

  test("a reconnecting client resumes from its seq and only gets the tail", async () => {
    const a = await client("plan-resume");
    a.type("one");
    await a.next((f) => f.op === "doc_ack" && f.seq === 1);
    const b = await client("plan-resume");
    b.type("two");
    await a.next((f) => f.op === "doc_update" && f.seq === 2);
    a.ws.send(JSON.stringify({ op: "sub", id: "d2", kind: "doc", doc: "plan-resume", epoch: 1, since: "1" }));
    const resumed = await a.next((f) => f.id === "d2" && f.op === "doc_ack" && f.resumed);
    expect(resumed.seq).toBe(2);
    const tail = await a.next((f) => f.id === "d2" && f.op === "doc_update");
    expect(typeof tail.update).toBe("string");
    a.close();
    b.close();
  });

  test("rotation installs a compact state as a new epoch and resets every subscriber", async () => {
    const a = await client("plan-rotate");
    a.type("old history");
    await a.next((f) => f.op === "doc_ack");
    const fresh = new Y.Doc();
    fresh.get("root", Y.XmlText).insert(0, "compact");
    const res = await req("POST", "/api/v1/docs/plan-rotate/rotate", { body: { epoch: 1, state: b64(Y.encodeStateAsUpdate(fresh)) }});
    expect(res.status).toBe(200);
    expect((await res.json()).epoch).toBe(2);
    const reset = await a.next((f) => f.op === "doc_reset");
    expect(reset.epoch).toBe(2);
    expect(a.text()).toBe("compact");
    a.close();
  });

  describe("with a declared schema", () => {
    const SD = `t-schema-${RUN}`;
    const manifest = {
      docs: {
        "plan-*": {
          nodes: {
            root: { children: ["paragraph", "decision"] },
            paragraph: { children: ["text"] },
            text: {},
            decision: { attrs: { __id: { ref: "decisions" } } },
          },
        },
      },
    };
    const base = { __format: 0, __style: "", __indent: 0, __dir: null, __textFormat: 0, __textStyle: "" };

    beforeAll(async () => {
      expect((await deploy(SD, { "index.html": "<h1>schema</h1>", ".world.json": JSON.stringify(manifest) })).status).toBe(200);
    });

    function paragraph(root: Y.XmlText, text: string): void {
      const p = new Y.XmlText();
      root.insertEmbed(root.length, p);
      for (const [k, v] of Object.entries({ __type: "paragraph", ...base })) p.setAttribute(k, v as string);
      const run = new Y.Map();
      p.insertEmbed(0, run);
      for (const [k, v] of Object.entries({ __type: "text", __format: 0, __style: "", __mode: 0, __detail: 0 })) run.set(k, v);
      p.insert(1, text);
    }

    test("a well-formed update commits; an undeclared node is rejected and the doc is untouched", async () => {
      const a = await client("plan-schema", {}, SD);
      a.ydoc.transact(() => paragraph(a.ydoc.get("root", Y.XmlText), "fine"));
      await a.next((f) => f.op === "doc_ack" && f.seq === 1);

      a.ydoc.transact(() => {
        const bad = new Y.XmlElement();
        a.ydoc.get("root", Y.XmlText).insertEmbed(a.ydoc.get("root", Y.XmlText).length, bad);
        bad.setAttribute("__type", "script");
      });
      const rejected = await a.next((f) => f.op === "doc_rejected");
      expect(rejected.rule).toBe("type");
      expect(rejected.reason).toContain('"script"');
      // the client resynced from the state in the frame: the script node is gone
      const got = await (await req("GET", "/api/v1/docs/plan-schema", { site: SD })).json();
      expect(got.seq).toBe(1);
      a.close();
    });

    test("a projection must reference an existing record", async () => {
      const a = await client("plan-refs", {}, SD);
      const decision = (id: string) =>
        a.ydoc.transact(() => {
          const el = new Y.XmlElement();
          a.ydoc.get("root", Y.XmlText).insertEmbed(a.ydoc.get("root", Y.XmlText).length, el);
          el.setAttribute("__type", "decision");
          el.setAttribute("__id", id);
        });
      decision("doc_missing");
      const rejected = await a.next((f) => f.op === "doc_rejected");
      expect(rejected.rule).toBe("ref");

      const rec = await (await req("POST", "/api/v1/db/decisions", { body: { text: "we decided" }, site: SD })).json();
      decision(rec.id);
      await a.next((f) => f.op === "doc_ack" && f.seq === 1);
      a.close();
    });

    test("the HTTP path reports the violation as invalid_request with its rule", async () => {
      const d = new Y.Doc();
      const el = new Y.XmlElement();
      d.get("root", Y.XmlText).insertEmbed(0, el);
      el.setAttribute("__type", "iframe");
      const res = await req("POST", "/api/v1/docs/plan-http-bad/updates", { body: { epoch: 1, update: b64(Y.encodeStateAsUpdate(d)) }, site: SD});
      expect(res.status).toBe(400);
      const err = (await res.json()).error;
      expect(err.code).toBe("invalid_request");
      expect(err.rule).toBe("type");
    });
  });

  test("an idle document is snapshotted and served identically afterwards", async () => {
    const a = await client("plan-idle");
    a.type("durable");
    await a.next((f) => f.op === "doc_ack");
    a.close();
    await Bun.sleep(700);
    const got = await (await req("GET", "/api/v1/docs/plan-idle")).json();
    const d = new Y.Doc();
    Y.applyUpdate(d, unb64(got.state));
    expect(d.get("root", Y.XmlText).toString()).toBe("durable");
  });
});


describe("connectors", () => {
  const CPORT = 9950 + Math.floor(Math.random() * 300);
  const CB = `http://localhost:${CPORT}`;
  const GRANTED = `c1-${RUN}`;
  const UNGRANTED = `c2-${RUN}`;
  let cproc: ReturnType<typeof Bun.spawn>;
  let cdir: string;
  let stub: ReturnType<typeof Bun.serve>;
  let seen: { method: string; params: any }[] = [];

  const creq = (method: string, path: string, opts: { body?: unknown; site?: string } = {}) => {
    const headers: Record<string, string> = { host: `${opts.site ?? GRANTED}.worlds.localhost`, "x-worlds-csrf": "1" };
    let body: BodyInit | undefined;
    if (opts.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opts.body); }
    return fetch(`${CB}${path}`, { method, headers, body });
  };

  beforeAll(async () => {
    // A stub MCP server, not a dev short-circuit: a fake success would make "did the
    // issue actually get filed?" indistinguishable from the real thing.
    stub = Bun.serve({
      port: 0,
      async fetch(r) {
        const b = (await r.json()) as { method: string; params: any; id?: number };
        seen.push({ method: b.method, params: b.params });
        if (b.method === "notifications/initialized") return new Response(null, { status: 202 });
        const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: b.id, result });
        if (b.method === "initialize") return reply({ protocolVersion: "2025-06-18" });
        if (b.method === "tools/list") {
          return reply({ tools: [
            { name: "create_issue", description: "file one", inputSchema: { type: "object" } },
            { name: "delete_everything", description: "nope", inputSchema: { type: "object" } },
          ] });
        }
        if (b.params?.name === "boom") return reply({ isError: true, content: [{ type: "text", text: "team not found" }] });
        return reply({ content: [{ type: "text", text: JSON.stringify({ identifier: "ENG-9" }) }] });
      },
    });
    const registry = JSON.stringify([{
      name: "linear",
      url: `http://localhost:${stub.port}/mcp`,
      token_env: "STUB_TOKEN",
      sites: { [GRANTED]: {
        tools: ["create_issue", "boom"],
        args: { create_issue: { teamId: "PINNED" } },
        stamp: { create_issue: ["description"] },
      } },
    }, {
      // Granted, but the operator never set the token — the first thing a real setup hits.
      name: "halfwired",
      url: `http://localhost:${stub.port}/mcp`,
      token_env: "NEVER_SET_TOKEN",
      sites: { [GRANTED]: { tools: ["create_issue"] } },
    }]);
    cdir = await mkdtemp(join(tmpdir(), "worlds-connect-"));
    cproc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, WORLDS_PORT: String(CPORT), WORLDS_DATA_DIR: cdir, WORLDS_DEV: "1",
             WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0",
             WORLDS_CONNECTORS: registry, STUB_TOKEN: "stub_secret" },
      stdout: "ignore", stderr: "ignore",
    });
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${CB}/healthz`)).ok) break; } catch { /* booting */ }
      await Bun.sleep(100);
    }
    for (const site of [GRANTED, UNGRANTED]) {
      const body = await bundle({ "index.html": `<h1>${site}</h1>` });
      const res = await fetch(`${CB}/api/v1/deploy?site=${site}`, { method: "POST", headers: { host: "home.worlds.localhost", "x-worlds-csrf": "1" }, body });
      if (res.status !== 200) throw new Error(`deploy failed: ${res.status} ${await res.text()}`);
    }
  });
  afterAll(async () => { cproc?.kill(); stub?.stop(true); await rm(cdir, { recursive: true, force: true }); });

  test("a granted site lists its connector; an ungranted one sees nothing", async () => {
    const mine = await (await creq("GET", "/api/v1/connect")).json();
    expect(mine.items).toContainEqual({ name: "linear", tools: ["create_issue", "boom"] });
    const theirs = await (await creq("GET", "/api/v1/connect", { site: UNGRANTED })).json();
    expect(theirs.items).toEqual([]);
  });

  test("tools are filtered to the allowlist", async () => {
    const res = await (await creq("GET", "/api/v1/connect/linear/tools")).json();
    expect(res.items.map((t: any) => t.name)).toEqual(["create_issue"]);
  });

  test("an ungranted site cannot call, and cannot tell the connector exists", async () => {
    const res = await creq("POST", "/api/v1/connect/linear/call", { site: UNGRANTED, body: { tool: "create_issue", args: {} } });
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
    const missing = await creq("POST", "/api/v1/connect/nope/call", { body: { tool: "x", args: {} } });
    expect((await missing.json()).error.code).toBe("not_found");
  });

  test("a connector with no token names the missing variable instead of failing vaguely", async () => {
    const res = await creq("POST", "/api/v1/connect/halfwired/call", { body: { tool: "create_issue", args: {} } });
    const err = (await res.json()).error;
    expect(err.code).toBe("upstream_error");
    expect(err.message).toContain("NEVER_SET_TOKEN");
  });

  test("a granted connector still refuses a tool outside the allowlist", async () => {
    const res = await creq("POST", "/api/v1/connect/linear/call", { body: { tool: "delete_everything", args: {} } });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden");
  });

  test("forced args beat a hostile caller, and the stamp names the site and requester", async () => {
    seen = [];
    const res = await creq("POST", "/api/v1/connect/linear/call", {
      body: { tool: "create_issue", args: { title: "t", description: "body", teamId: "ATTACKER" } },
    });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.result.identifier).toBe("ENG-9");
    const call = seen.find((s) => s.method === "tools/call")!;
    expect(call.params.arguments.teamId).toBe("PINNED");
    expect(call.params.arguments.description).toContain("body");
    expect(call.params.arguments.description).toContain(GRANTED);
    expect(call.params.arguments.description).toContain("dev@localhost");
  });

  test("a tool error surfaces the tool's own message as upstream_error", async () => {
    const res = await creq("POST", "/api/v1/connect/linear/call", { body: { tool: "boom", args: {} } });
    expect(res.status).toBe(502);
    const err = (await res.json()).error;
    expect(err.code).toBe("upstream_error");
    expect(err.message).toContain("team not found");
  });

  test("oversized args are refused", async () => {
    const res = await creq("POST", "/api/v1/connect/linear/call", {
      body: { tool: "create_issue", args: { title: "x".repeat(70000) } },
    });
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("payload_too_large");
  });

  test("the SDK hands back the tool's result, not the HTTP envelope", async () => {
    const js = await Bun.file(new URL("../sdk/worlds.js", import.meta.url)).text();
    const sandbox: Record<string, unknown> = {
      WebSocket,
      location: { protocol: "http:", host: `localhost:${CPORT}`, pathname: "/", href: `${CB}/` },
      performance, setTimeout, clearTimeout, setInterval, clearInterval,
      fetch: (url: string, init: RequestInit = {}) =>
        fetch(`${CB}${url}`, { ...init, headers: { ...((init.headers ?? {}) as Record<string, string>), host: `${GRANTED}.worlds.localhost` } }),
      document: undefined, addEventListener: () => {}, navigator: { sendBeacon: () => true }, console,
    };
    sandbox.globalThis = {};
    const w = new Function(...Object.keys(sandbox), `${js}\nreturn globalThis.worlds;`)(...Object.values(sandbox)) as any;
    const out = await w.connect.call("linear", "create_issue", { title: "t" });
    // The envelope's ok/connector/tool are for curl and the audit log, not for callers.
    expect(out.identifier).toBe("ENG-9");
    expect(out.ok).toBeUndefined();
  });

  test("a call without the CSRF header is refused", async () => {
    const res = await fetch(`${CB}/api/v1/connect/linear/call`, {
      method: "POST",
      headers: { host: `${GRANTED}.worlds.localhost`, "content-type": "application/json" },
      body: JSON.stringify({ tool: "create_issue", args: {} }),
    });
    expect((await res.json()).error.code).toBe("invalid_request");
  });
});

// The built SDK is browser code, but the socket half only needs WebSocket + a location,
// so it can be exercised against the real server. This covers sock.request's pending map
// and the lazy-connect path — the wire op is tested above, this is the client half.
describe("sdk socket over the real server", () => {
  test("worlds.ws.ping() resolves on a page that has only just loaded", async () => {
    const js = await Bun.file(new URL("../sdk/worlds.js", import.meta.url)).text();
    const sandbox: Record<string, unknown> = {
      WebSocket,
      location: { protocol: "http:", host: `localhost:${PORT}`, pathname: "/", href: `http://localhost:${PORT}/` },
      performance,
      setTimeout, clearTimeout, setInterval, clearInterval,
      fetch: () => Promise.reject(new Error("no http in this sandbox")),
      document: undefined,
      addEventListener: () => {},
      navigator: { sendBeacon: () => true },
      console,
    };
    const globalsObj: Record<string, unknown> = {};
    sandbox.globalThis = globalsObj;
    const run = new Function(...Object.keys(sandbox), `${js}\nreturn globalThis.worlds;`);
    const w = run(...Object.values(sandbox)) as any;
    // First call on a cold socket: it is still CONNECTING, and must wait rather than fail.
    const pong = await w.ws.ping();
    expect(typeof pong.rtt).toBe("number");
    expect(pong.rtt).toBeGreaterThanOrEqual(0);
    expect(typeof pong.serverAt).toBe("number");
    expect(typeof pong.skew).toBe("number");
    // And again on a warm one.
    const second = await w.ws.ping();
    expect(typeof second.rtt).toBe("number");
  });
});

describe("ownership by email (own server, restarted with owner env)", () => {
  const OPORT = 10300 + Math.floor(Math.random() * 300);
  const OB = `http://localhost:${OPORT}`;
  const H = `o${RUN}`;
  const OWNER = `${H}@x.com`;
  const SAME_HANDLE = `${H}@y.com`;
  const SITE = `ow-${RUN}`;
  const SNAPSHOT = "snapshot@worlds.local";
  let oproc: ReturnType<typeof Bun.spawn> | undefined;
  let odir: string;

  async function boot(env: Record<string, string> = {}) {
    if (oproc) { oproc.kill(); await oproc.exited; }
    oproc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, WORLDS_PORT: String(OPORT), WORLDS_DATA_DIR: odir, WORLDS_DEV: "1", WORLDS_DISABLE_WORKERS: "1",
             WORLDS_SEED: "0", WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", ...env },
      stdout: "ignore", stderr: "ignore",
    });
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${OB}/healthz`)).ok) return; } catch { /* booting */ }
      await Bun.sleep(100);
    }
    throw new Error("ownership server did not boot");
  }

  // Straight to the database the server uses, to fake a row from before owner emails existed.
  async function rawSql(text: string, params: unknown[]) {
    if (process.env.WORLDS_DB === "sqlite") {
      const db = new Database(join(odir, "worlds.sqlite"));
      db.query(text.replace(/\$\d+/g, "?")).run(...(params as never[]));
      db.close();
      return;
    }
    const db = new SQL(process.env.DATABASE_URL ?? "postgres://world:world@localhost:5499/world");
    await db.unsafe(text, params);
    await db.close();
  }

  const at = (method: string, path: string, email: string, opts: { raw?: Blob; body?: unknown; site?: string } = {}) => {
    const headers: Record<string, string> = { host: `${opts.site ?? "home"}.worlds.localhost`, "x-worlds-csrf": "1", "x-auth-request-email": email };
    let body: BodyInit | undefined = opts.raw;
    if (opts.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opts.body); }
    return fetch(`${OB}${path}`, { method, headers, body });
  };
  async function tarball(site: string, email: string) {
    return at("POST", `/api/v1/deploy?site=${site}`, email, { raw: await bundle({ "index.html": `<h1>${site}</h1>` }) });
  }
  function folder(site: string, email: string) {
    return at("POST", "/api/v1/deploy-folder", email, { body: { site, files: { "index.html": `<h1>${site}</h1>` } } });
  }
  async function mcp(email: string, name: string, args: Record<string, unknown>) {
    const r = await (await at("POST", "/mcp", email, { body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } })).json();
    return r.result as { isError?: boolean; content: { text: string }[] };
  }
  const mcpDeploy = (email: string, site: string) => mcp(email, "deploy_site", { name: site, files: { "index.html": "<h1>mcp</h1>" } });
  const remove = (site: string, email: string) => at("DELETE", `/api/v1/sites/${site}`, email);

  beforeAll(async () => {
    odir = await mkdtemp(join(tmpdir(), "world-owner-"));
    await boot();
  });
  afterAll(async () => { oproc?.kill(); await rm(odir, { recursive: true, force: true }); });

  test("the full email owns a site: the same handle on another domain can't redeploy or delete it", async () => {
    expect((await tarball(SITE, OWNER)).status).toBe(200);
    await rawSql("UPDATE sites SET visibility = 'members' WHERE name = $1", [SITE]);

    const hijack = await tarball(SITE, SAME_HANDLE);
    expect(hijack.status).toBe(403);
    expect((await hijack.json()).error.code).toBe("forbidden");
    expect((await folder(SITE, SAME_HANDLE)).status).toBe(403);
    const viaMcp = await mcpDeploy(SAME_HANDLE, SITE);
    expect(viaMcp.isError).toBe(true);
    expect(viaMcp.content[0]!.text).toContain("forbidden");
    expect((await remove(SITE, SAME_HANDLE)).status).toBe(403);
    expect((await mcp(SAME_HANDLE, "delete_site", { name: SITE })).isError).toBe(true);
    expect((await at("DELETE", "/api/v1/docs/plan", SAME_HANDLE, { site: SITE })).status).toBe(403);

    expect((await tarball(SITE, OWNER)).status).toBe(200);
    expect((await tarball(SITE, OWNER.toUpperCase())).status).toBe(200);
    expect((await folder(SITE, OWNER)).status).toBe(200);
    expect((await mcpDeploy(OWNER, SITE)).isError).toBeFalsy();
  });

  test("the screenshot identity can never deploy or delete", async () => {
    expect((await tarball(`${SITE}-snap`, SNAPSHOT)).status).toBe(403);
    expect((await folder(`${SITE}-snap`, SNAPSHOT)).status).toBe(403);
    expect((await mcpDeploy(SNAPSHOT, `${SITE}-snap`)).isError).toBe(true);
    const del = await remove(SITE, SNAPSHOT);
    expect(del.status).toBe(403);
    expect((await del.json()).error.message).toContain("not allowed to deploy on this instance");
  });

  test("no listing or tool output carries an owner's email", async () => {
    const bodies = await Promise.all([
      at("GET", "/api/v1/sites", OWNER), at("GET", `/api/v1/sites?creator=${H}`, OWNER), at("GET", `/api/v1/sites/${SITE}`, OWNER),
      at("GET", "/api/v1/universe", OWNER), at("GET", `/api/v1/creators/${H}`, OWNER),
      at("GET", `/api/v1/db/sites/site_${SITE}?site=home`, OWNER),
    ].map(async (r) => { const res = await r; expect(res.status).toBe(200); return res.text(); }));
    for (const tool of [["list_sites", {}], ["get_site", { name: SITE }], ["my_sites", {}]] as const) {
      bodies.push((await mcp(OWNER, tool[0], tool[1])).content[0]!.text);
    }
    expect(bodies.join("\n")).toContain(SITE);
    for (const b of bodies) {
      expect(b).not.toContain(OWNER);
      expect(b).not.toContain("owner_email");
      expect(b).not.toContain("contributor_emails");
    }
  });

  test("a site without an owner email is locked until WORLDS_OWNER_BACKFILL assigns one, which never replaces an owner", async () => {
    const legacy = `${SITE}-legacy`;
    const kept = `${SITE}-kept`;
    const L = `l${RUN}`;
    expect((await tarball(legacy, `${L}@x.com`)).status).toBe(200);
    expect((await tarball(kept, `${L}@other.com`)).status).toBe(200);
    await rawSql("UPDATE sites SET owner_email = NULL WHERE name = $1", [legacy]);

    const locked = await tarball(legacy, `${L}@x.com`);
    expect(locked.status).toBe(403);
    expect((await locked.json()).error.message).toContain("WORLDS_OWNER_BACKFILL");
    expect((await remove(legacy, `${L}@x.com`)).status).toBe(403);

    const env = { WORLDS_OWNER_BACKFILL: `${L}:${L.toUpperCase()}@X.com, nobody:nobody@x.com` };
    await boot(env);
    expect((await tarball(legacy, `${L}@x.com`)).status).toBe(200);
    expect((await tarball(kept, `${L}@x.com`)).status).toBe(403);
    expect((await tarball(kept, `${L}@other.com`)).status).toBe(200);

    await boot(env);
    expect((await tarball(legacy, `${L}@x.com`)).status).toBe(200);
    expect((await tarball(kept, `${L}@x.com`)).status).toBe(403);
  });

  test("WORLDS_DEPLOYERS limits who may deploy or delete at all", async () => {
    const outsider = `b${RUN}@x.com`;
    await boot({ WORLDS_DEPLOYERS: ` ${OWNER.toUpperCase()} ,someone@else.com` });

    const refused = await tarball(`${SITE}-new`, outsider);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.message).toBe("not allowed to deploy on this instance");
    expect((await folder(`${SITE}-new`, outsider)).status).toBe(403);
    expect((await mcpDeploy(outsider, `${SITE}-new`)).isError).toBe(true);
    expect((await remove(SITE, outsider)).status).toBe(403);
    expect((await tarball(`${SITE}-new`, SNAPSHOT)).status).toBe(403);

    expect((await tarball(SITE, OWNER)).status).toBe(200);
    expect((await remove(SITE, OWNER)).status).toBe(200);
  });
});

describe("api tokens (google mode)", () => {
  const TPORT = 10700 + Math.floor(Math.random() * 300);
  const TB = `http://localhost:${TPORT}`;
  const SECRET = "tok-secret";
  const OWNER = `tok${RUN}@x.com`;
  const OTHER = `other${RUN}@x.com`;
  const SITE = `tok-${RUN}`;
  const FOREIGN = `tok-${RUN}-theirs`;
  let tproc: ReturnType<typeof Bun.spawn>;
  let tdir: string;
  let env: Record<string, string>;
  let owner: { id: string; token: string };
  const secrets: string[] = [];

  const cookie = (email: string) =>
    `world_session=${sealAs(SECRET, "session", { email, name: "Tester", picture: "", exp: Date.now() + 3_600_000 })}`;
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const at = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
    fetch(`${TB}${path}`, {
      method,
      redirect: "manual",
      headers: { "x-worlds-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  async function deployAs(site: string, headers: Record<string, string>) {
    const body = await bundle({ "index.html": `<h1>${site}</h1>` });
    return fetch(`${TB}/api/v1/deploy?site=${site}`, { method: "POST", headers: { "x-worlds-csrf": "1", ...headers }, body });
  }
  function admin(...args: string[]): { code: number; out: string } {
    const r = Bun.spawnSync(["bun", "server/admin.ts", ...args], { cwd: new URL("..", import.meta.url).pathname, env });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
  }
  function mintOwner(email: string, extra: string[] = []): { id: string; token: string } {
    const r = admin("token", "create-owner", "--email", email, "--label", "test", ...extra);
    if (r.code !== 0) throw new Error(`create-owner failed: ${r.out}`);
    const token = r.out.split("\n").find((l) => l.startsWith("wt_"))!;
    secrets.push(token.slice(20));
    return { id: token.slice(3, 19), token };
  }
  async function rawSql(text: string, params: unknown[]) {
    if (process.env.WORLDS_DB === "sqlite") {
      const db = new Database(join(tdir, "worlds.sqlite"));
      db.query(text.replace(/\$\d+/g, "?")).run(...(params as never[]));
      db.close();
      return;
    }
    const db = new SQL(process.env.DATABASE_URL ?? "postgres://world:world@localhost:5499/world");
    await db.unsafe(text, params);
    await db.close();
  }

  beforeAll(async () => {
    tdir = await mkdtemp(join(tmpdir(), "worlds-tok-"));
    env = { ...process.env, WORLDS_PORT: String(TPORT), WORLDS_DATA_DIR: tdir, WORLDS_DEV: "0", WORLDS_AUTH: "google",
            WORLDS_SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret",
            WORLDS_PUBLIC_ORIGIN: TB, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0", WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "" } as Record<string, string>;
    tproc = Bun.spawn(["bun", "server/index.ts"], { cwd: new URL("..", import.meta.url).pathname, env, stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${TB}/healthz`)).ok) break; } catch { /* booting */ }
      await Bun.sleep(100);
    }
    owner = mintOwner(OWNER);
    const theirs = await deployAs(FOREIGN, { cookie: cookie(OTHER) });
    if (theirs.status !== 200) throw new Error(`deploy failed: ${theirs.status} ${await theirs.text()}`);
    await rawSql("UPDATE sites SET visibility = 'members' WHERE name = $1", [FOREIGN]);
  });
  afterAll(async () => { tproc?.kill(); await rm(tdir, { recursive: true, force: true }); });

  test("an owner token signs in without a cookie and deploys a site its email owns", async () => {
    const me = await at("GET", "/api/v1/me", bearer(owner.token));
    expect(me.status).toBe(200);
    expect((await me.json()).email).toBe(OWNER);
    expect((await deployAs(SITE, bearer(owner.token))).status).toBe(200);
    expect((await deployAs(SITE, bearer(owner.token))).status).toBe(200);
    expect((await deployAs(FOREIGN, bearer(owner.token))).status).toBe(403);
    const page = await at("GET", "/", { ...bearer(owner.token), accept: "text/html" });
    expect(page.status).toBe(200);
  });

  test("a bad, revoked or expired token is 401, even next to a valid cookie, and never a redirect", async () => {
    const revoked = mintOwner(OWNER);
    expect(admin("token", "revoke", revoked.id).code).toBe(0);
    const expired = mintOwner(OWNER, ["--expires-days", "1"]);
    await rawSql("UPDATE tokens SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 1000).toISOString(), expired.id]);
    const tampered = owner.token.slice(0, -2) + (owner.token.endsWith("AA") ? "BB" : "AA");
    for (const t of ["wt_bad", tampered, revoked.token, expired.token, `wt_0123456789abcdef_${"A".repeat(43)}`]) {
      const me = await at("GET", "/api/v1/me", bearer(t));
      expect(me.status).toBe(401);
      expect((await me.json()).error.code).toBe("unauthorized");
      expect((await at("GET", "/api/v1/me", { ...bearer(t), cookie: cookie(OWNER) })).status).toBe(401);
      const html = await at("GET", "/", { ...bearer(t), accept: "text/html" });
      expect(html.status).toBe(401);
      expect(html.headers.get("location")).toBeNull();
    }
  });

  test("admin actions refuse a cookie session", async () => {
    const res = await at("GET", "/api/v1/admin/tokens", { cookie: cookie(OWNER) });
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toBe("admin actions need an owner token");
    expect((await at("POST", "/api/v1/admin/tokens", { cookie: cookie(OWNER) }, { label: "x", site: SITE, collections: ["a"], ops: ["create"] })).status).toBe(403);
  });

  test("an owner token creates, lists and revokes writer tokens for its own sites", async () => {
    const body = { label: "ingest", site: SITE, collections: ["events", "runs"], ops: ["create", "upsert"], expires_days: 30 };
    const created = await at("POST", "/api/v1/admin/tokens", bearer(owner.token), body);
    expect(created.status).toBe(200);
    const writer = await created.json();
    expect(writer.token).toStartWith(`wt_${writer.id}_`);
    secrets.push(writer.token.slice(20));

    expect((await at("POST", "/api/v1/admin/tokens", bearer(owner.token), { ...body, site: FOREIGN })).status).toBe(403);
    expect((await at("POST", "/api/v1/admin/tokens", bearer(owner.token), { ...body, ops: ["drop"] })).status).toBe(400);
    expect((await at("POST", "/api/v1/admin/tokens", bearer(owner.token), { ...body, collections: ["Bad Name"] })).status).toBe(400);

    const listed = await at("GET", "/api/v1/admin/tokens", bearer(owner.token));
    expect(listed.status).toBe(200);
    const text = await listed.text();
    expect(text).not.toContain("secret_hash");
    const item = JSON.parse(text).items.find((t: { id: string }) => t.id === writer.id);
    expect(item).toMatchObject({ kind: "writer", label: "ingest", site: SITE, collections: ["events", "runs"], ops: ["create", "upsert"], revoked_at: null });
    expect(item.expires_at).toBeTruthy();
    const mine = JSON.parse(text).items.find((t: { id: string }) => t.id === owner.id);
    expect(mine.kind).toBe("owner");
    expect(mine.last_used_at).toBeTruthy();

    // A writer token is not a person on the private origin.
    for (const res of [
      await at("GET", "/api/v1/me", bearer(writer.token)),
      await at("POST", "/api/v1/db/events", { ...bearer(writer.token), host: `${SITE}.worlds.localhost` }, { n: 1 }),
      await deployAs(SITE, bearer(writer.token)),
      await at("GET", "/api/v1/admin/tokens", bearer(writer.token)),
    ]) expect(res.status).toBe(401);

    const other = mintOwner(OTHER);
    expect((await at("DELETE", `/api/v1/admin/tokens/${writer.id}`, bearer(other.token))).status).toBe(404);
    const revoked = await at("DELETE", `/api/v1/admin/tokens/${writer.id}`, bearer(owner.token));
    expect(revoked.status).toBe(200);
    expect((await revoked.json()).revoked_at).toBeTruthy();
    const after = (await (await at("GET", "/api/v1/admin/tokens", bearer(owner.token))).json()).items;
    expect(after.find((t: { id: string }) => t.id === writer.id).revoked_at).toBeTruthy();
  });

  test("a token secret appears only in its create output", async () => {
    const outputs = [
      await (await at("GET", "/api/v1/admin/tokens", bearer(owner.token))).text(),
      await (await at("GET", "/api/v1/me", bearer(owner.token))).text(),
      admin("token", "list", "--email", OWNER).out,
      admin("token", "list", "--email", OTHER).out,
    ];
    expect(secrets.length).toBeGreaterThan(2);
    for (const o of outputs) {
      expect(o).not.toContain("secret_hash");
      for (const s of secrets) expect(o).not.toContain(s);
    }
    expect(outputs[2]).toContain(owner.id);
  });
});
