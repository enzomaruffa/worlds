import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as Y from "yjs";

// The open origin serves a few public sites to anyone, and nothing else: every other
// path, credential or trick on its Host gets one constant 404.

const RUN = Date.now().toString(36);
const ROOT = new URL("..", import.meta.url).pathname;
const OPEN = "static.test";
const PRIVATE = "worlds.test";
const OWNER = "o@x.test";
const SECRET_KEY = "exposure-secret";
const PUB = `pub-${RUN}`;
const SECRET = `secret-${RUN}`;
const SHH = `shh-${RUN}`;
const NOTLISTED = `notlisted-${RUN}`;
const GPUB = `gpub-${RUN}`;
const BIG = randomBytes(3 * 1024 * 1024);
const INDEX = `<!doctype html><h1>public ${PUB}</h1>`;
const PACK = `name = "pack-${RUN}"\n`;

async function bundle(files: Record<string, string | Uint8Array>): Promise<Blob> {
  const dir = await mkdtemp(join(tmpdir(), "world-bundle-"));
  for (const [name, content] of Object.entries(files)) await Bun.write(join(dir, name), content);
  const tar = join(dir, "out.tgz");
  Bun.spawnSync(["tar", "-czf", tar, "-C", dir, ...Object.keys(files)]);
  const blob = new Blob([await Bun.file(tar).arrayBuffer()]);
  await rm(dir, { recursive: true, force: true });
  return blob;
}

async function waitUp(base: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) return; } catch { /* booting */ }
    await Bun.sleep(100);
  }
  throw new Error("server did not boot");
}

function mintOwner(env: Record<string, string>, email: string): string {
  const r = Bun.spawnSync(["bun", "server/admin.ts", "token", "create-owner", "--email", email, "--label", "test"], { cwd: ROOT, env });
  const token = r.stdout.toString().split("\n").find((l) => l.startsWith("wt_"));
  if (!token) throw new Error(`create-owner failed: ${r.stderr.toString()}`);
  return token;
}

function sealAs(secret: string, typ: string, obj: object): string {
  const key = createHmac("sha256", secret).update(`worlds/v2/${typ}`).digest();
  const payload = Buffer.from(JSON.stringify({ ...obj, typ })).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("hex")}`;
}

interface Answer { status: number; headers: Record<string, string>; body: string }

function headersOf(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => { if (k !== "date") out[k] = v; });
  return out;
}

async function answer(res: Response): Promise<Answer> {
  return { status: res.status, headers: headersOf(res.headers), body: await res.text() };
}

// fetch() resolves dot segments before sending, so traversal probes go out as raw bytes.
function raw(port: number, target: string, headers: Record<string, string>): Promise<Answer> {
  return new Promise((done, fail) => {
    const sock = connect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    sock.on("data", (c: Buffer) => chunks.push(c));
    sock.on("error", fail);
    sock.on("end", () => {
      const text = Buffer.concat(chunks).toString("latin1");
      const split = text.indexOf("\r\n\r\n");
      const [status, ...lines] = text.slice(0, split).split("\r\n");
      const out: Record<string, string> = {};
      for (const l of lines) {
        const i = l.indexOf(":");
        const k = l.slice(0, i).trim().toLowerCase();
        if (k !== "date" && k !== "connection") out[k] = l.slice(i + 1).trim();
      }
      done({ status: Number(status!.split(" ")[1]), headers: out, body: text.slice(split + 4) });
    });
    const lines = [`GET ${target} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), "connection: close", "", ""];
    sock.write(lines.join("\r\n"));
  });
}

const PLATFORM: [string, string][] = [
  ["GET", "/"], ["GET", "/healthz"], ["GET", "/app/PUB/"], ["GET", "/app/SECRET/"], ["GET", "/api/v1/sites"],
  ["GET", "/api/v1/universe"], ["GET", "/api/v1/me"], ["GET", "/api/v1/site"], ["GET", "/api/v1/db/x"],
  ["POST", "/api/v1/deploy"], ["GET", "/api/v1/deploys"], ["GET", "/api/v1/admin/tokens"], ["GET", "/api/v1/assets/PUB"],
  ["GET", "/api/v1/socket"], ["POST", "/mcp"], ["GET", "/auth/login"], ["GET", "/auth/callback"], ["POST", "/auth/logout"],
  ["GET", "/u/PUB/x"], ["GET", "/u/SECRET/x"], ["GET", "/profile"], ["GET", "/@a"],
  ["GET", "/sites/SECRET/"], ["GET", "/sites/SHH/"], ["GET", "/sites/NOTLISTED/"], ["GET", "/sites/nope/"],
  ["GET", "/sites/SECRET"], ["GET", "/sites/PUB/.world.json"], ["GET", "/sites/PUB/.env"], ["GET", "/sites/PUB/%2eworld.json"],
  ["GET", "/sites/PUB/play/../.world.json"], ["GET", "/sites/PUB/%2e%2e/SECRET/"], ["GET", "/sites/PUB/..%2fSECRET%2findex.html"],
  ["GET", "/sites/PUB/%252e%252e%252fSECRET%252findex.html"], ["GET", "/sites/PUB/..%5cSECRET%5cindex.html"],
  ["GET", "/sites/%50UB/"], ["GET", "/sites/"], ["GET", "/sites"], ["PUT", "/sites/PUB/index.html"], ["DELETE", "/sites/PUB/"],
];
const RAW = ["/sites/PUB/../SECRET/", "/sites/PUB/../../app/SECRET/", "/sites/PUB/%2e%2e/SECRET/", "/sites/PUB/%2E%2E%2FSECRET%2F", "/sites/PUB/./.world.json"];

describe("open origin (google, path routing)", () => {
  const PORT = 12100 + Math.floor(Math.random() * 400);
  const BASE = `http://127.0.0.1:${PORT}`;
  let proc: ReturnType<typeof Bun.spawn>;
  let dir: string;
  let env: Record<string, string>;
  let token: string;
  let notFound: Answer;
  let rawNotFound: Answer;
  let pubIndex: Answer;

  const exp = () => Date.now() + 3_600_000;
  const cookie = () => `__Host-world_session=${sealAs(SECRET_KEY, "session", { email: OWNER, name: "O", picture: "", exp: exp() })}`;
  const name = (p: string) => p.replaceAll("PUB", PUB).replaceAll("NOTLISTED", NOTLISTED).replaceAll("SECRET", SECRET).replaceAll("SHH", SHH);
  const at = (host: string, method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    fetch(`${BASE}${path}`, { method, redirect: "manual", headers: { host, ...headers }, body });
  const priv = (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    at(PRIVATE, method, path, { cookie: cookie(), "x-worlds-csrf": "1", ...headers }, body);
  const admin = (site: string, visibility: string) =>
    at(PRIVATE, "PUT", `/api/v1/admin/sites/${site}/visibility`, { authorization: `Bearer ${token}`, "content-type": "application/json" }, JSON.stringify({ visibility }));
  const deploy = async (site: string, files: Record<string, string | Uint8Array>) => {
    const form = new FormData();
    form.set("site", site);
    form.set("bundle", await bundle(files), "bundle.tgz");
    const res = await priv("POST", "/api/v1/deploy", {}, form);
    if (res.status !== 200) throw new Error(`deploy failed: ${res.status} ${await res.text()}`);
  };

  // Each identity a private request could carry, plus the ways a page might name a site.
  const credentials = (): Record<string, { headers: Record<string, string>; query: string }> => {
    const session = sealAs(SECRET_KEY, "session", { email: OWNER, name: "O", picture: "", exp: exp() });
    const state = sealAs(SECRET_KEY, "state", { rd: "/", exp: exp() });
    const snapshot = sealAs(SECRET_KEY, "snapshot", { email: "snapshot@worlds.local", name: "S", picture: "", site: SECRET, exp: exp() });
    const render = sealAs(SECRET_KEY, "render", { render: true, site: SECRET, exp: exp() });
    return {
      none: { headers: {}, query: "" },
      hostSession: { headers: { cookie: `__Host-world_session=${session}` }, query: "" },
      session: { headers: { cookie: `world_session=${session}` }, query: "" },
      stateCookie: { headers: { cookie: `world_session=${state}; __Host-world_session=${state}` }, query: "" },
      snapshot: { headers: { cookie: `world_snapshot=${snapshot}` }, query: "" },
      render: { headers: {}, query: `__render=${render}` },
      cfAccess: { headers: { "cf-access-authenticated-user-email": OWNER }, query: "" },
      authRequest: { headers: { "x-auth-request-email": OWNER }, query: "" },
      bearer: { headers: { authorization: `Bearer ${token}` }, query: "" },
      siteParam: { headers: {}, query: `site=${SECRET}` },
      siteHeader: { headers: { "x-worlds-site": SECRET }, query: "" },
    };
  };
  const withQuery = (path: string, q: string) => (q ? `${path}${path.includes("?") ? "&" : "?"}${q}` : path);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-exposure-"));
    env = {
      ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_ROUTING: "path",
      WORLDS_SESSION_SECRET: SECRET_KEY, GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret",
      WORLDS_BASE_DOMAIN: PRIVATE, WORLDS_PUBLIC_ORIGIN: `https://${PRIVATE}`, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0",
      WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", WORLDS_OPEN_HOST: OPEN, WORLDS_OPEN_ORIGIN: `http://${OPEN}`, WORLDS_OPEN_SITES: PUB,
      WORLDS_OPEN_REDIRECTS: `games/${PUB}=${PUB}`,
    } as Record<string, string>;
    proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
    await waitUp(BASE);
    token = mintOwner(env, OWNER);

    await deploy(SECRET, { "index.html": `<h1>secret ${SECRET}</h1>` });
    expect((await admin(SECRET, "members")).status).toBe(200);
    expect((await priv("POST", "/api/v1/db/notes", { "x-worlds-site": SECRET, "content-type": "application/json" }, JSON.stringify({ text: "launch codes" }))).status).toBe(200);
    const up = new FormData();
    up.set("file", new Blob(["shh"]), "x.txt");
    expect((await priv("POST", "/api/v1/uploads", { "x-worlds-site": SECRET }, up)).status).toBe(200);
    const y = new Y.Doc();
    y.get("root", Y.XmlText).insert(0, "plan");
    const update = JSON.stringify({ epoch: 1, update: Buffer.from(Y.encodeStateAsUpdate(y)).toString("base64") });
    expect((await priv("POST", "/api/v1/docs/plan/updates", { "x-worlds-site": SECRET, "content-type": "application/json" }, update)).status).toBe(200);

    await deploy(SHH, { "index.html": `<h1>restricted ${SHH}</h1>` });
    await deploy(PUB, {
      "index.html": INDEX,
      "play/big.bin": BIG,
      "pack/pack.toml": PACK,
      ".world.json": JSON.stringify({ description: "secret manifest", category: "games" }),
    });
    expect((await admin(PUB, "public")).status).toBe(200);
    await deploy(NOTLISTED, { "index.html": "<h1>not listed</h1>" });

    notFound = await answer(await at(OPEN, "GET", "/definitely-not-here"));
    rawNotFound = await raw(PORT, "/definitely-not-here", { host: OPEN });
    pubIndex = await answer(await at(OPEN, "GET", `/sites/${PUB}/`));
  });

  afterAll(async () => {
    proc?.kill();
    await rm(dir, { recursive: true, force: true });
  });

  test("the constant 404 is small, plain and uncacheable", () => {
    expect(notFound).toEqual({
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-length": "9" },
      body: "not found",
    });
    expect(rawNotFound.status).toBe(404);
    expect(rawNotFound.body).toBe("not found");
  });

  test("a site that is not in WORLDS_OPEN_SITES can't be made public", async () => {
    const res = await admin(NOTLISTED, "public");
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toContain("WORLDS_OPEN_SITES");
  });

  test("the private origin still sees the fixtures, so the 404s below are the open origin refusing", async () => {
    expect((await priv("GET", "/api/v1/me")).status).toBe(200);
    expect(await (await priv("GET", `/app/${SECRET}/`)).text()).toContain(`secret ${SECRET}`);
    expect(await (await priv("GET", `/app/${PUB}/.world.json`)).text()).toContain("secret manifest");
    expect((await priv("GET", `/u/${SECRET}/x.txt`)).status).toBe(200);
  });

  test("the public site serves with public caching and the open headers", async () => {
    expect(pubIndex.status).toBe(200);
    expect(pubIndex.body).toBe(INDEX);
    expect(pubIndex.headers["cache-control"]).toBe("public, no-cache");
    expect(pubIndex.headers["content-type"]).toStartWith("text/html");
    expect(pubIndex.headers["content-security-policy-report-only"]).toBe("connect-src 'self'; frame-ancestors 'none'; base-uri 'self'");
    expect(pubIndex.headers["x-content-type-options"]).toBe("nosniff");
    expect(pubIndex.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(pubIndex.headers["set-cookie"]).toBeUndefined();
    expect(pubIndex.body).not.toContain("worlds.js");

    const pack = await at(OPEN, "GET", `/sites/${PUB}/pack/pack.toml`);
    expect(pack.status).toBe(200);
    expect(await pack.text()).toBe(PACK);
    expect(pack.headers.get("cache-control")).toStartWith("public, ");
    expect(pack.headers.get("content-security-policy-report-only")).toBeNull();

    const part = await at(OPEN, "GET", `/sites/${PUB}/play/big.bin`, { range: "bytes=0-9" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 0-9/${BIG.length}`);
    expect(Buffer.from(await part.arrayBuffer()).equals(BIG.subarray(0, 10))).toBe(true);
    const head = await at(OPEN, "HEAD", `/sites/${PUB}/play/big.bin`);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(BIG.length));
    expect(head.headers.get("cache-control")).toBe("public, max-age=3600");

    const bare = await at(OPEN, "GET", `/sites/${PUB}`);
    expect(bare.status).toBe(301);
    expect(bare.headers.get("location")).toBe(`/sites/${PUB}/`);
    expect(bare.headers.get("set-cookie")).toBeNull();
  });

  test("the SDK is served with the private origin's cache headers", async () => {
    for (const path of ["/worlds.js", "/v1/worlds.js"]) {
      const open = await at(OPEN, "GET", path);
      const mine = await priv("GET", path);
      expect(open.status).toBe(200);
      expect(open.headers.get("cache-control")).toBe(mine.headers.get("cache-control"));
      expect(open.headers.get("content-type")).toBe(mine.headers.get("content-type"));
      expect(await open.text()).toBe(await mine.text());
      expect(open.headers.get("set-cookie")).toBeNull();
    }
  });

  test("every other path answers the constant 404, whatever credential rides along", async () => {
    for (const [label, cred] of Object.entries(credentials())) {
      const answers = await Promise.all(PLATFORM.map(async ([method, path]) => {
        const target = withQuery(name(path), cred.query);
        const body = method === "POST" ? "{}" : undefined;
        return [`${label} ${method} ${target}`, await answer(await at(OPEN, method, target, cred.headers, body))] as const;
      }));
      for (const [probe, got] of answers) expect({ probe, ...got }).toEqual({ probe, ...notFound });

      const raws = await Promise.all(RAW.map(async (path) => {
        const target = withQuery(name(path), cred.query);
        return [`${label} raw ${target}`, await raw(PORT, target, { host: OPEN, ...cred.headers })] as const;
      }));
      for (const [probe, got] of raws) expect({ probe, ...got }).toEqual({ probe, ...rawNotFound });

      const pub = await answer(await at(OPEN, "GET", withQuery(`/sites/${PUB}/`, cred.query), cred.headers));
      expect({ label, ...pub, headers: { ...pub.headers, etag: "", "last-modified": "" } })
        .toEqual({ label, ...pubIndex, headers: { ...pubIndex.headers, etag: "", "last-modified": "" } });
    }
  });

  test("any spelling of the open Host reaches the open handler; x-forwarded-host is ignored", async () => {
    for (const host of ["STATIC.TEST", "static.test:443", "static.test.", "static.test:8080"]) {
      expect((await at(host, "GET", `/sites/${PUB}/`)).status).toBe(200);
      for (const path of ["/healthz", "/api/v1/me", `/app/${SECRET}/`]) {
        expect({ host, path, ...(await answer(await at(host, "GET", path, { cookie: cookie() }))) }).toEqual({ host, path, ...notFound });
      }
    }
    const forwardedOpen = await at(PRIVATE, "GET", "/healthz", { "x-forwarded-host": OPEN });
    expect(forwardedOpen.status).toBe(200);
    expect(await forwardedOpen.text()).toBe("ok");
    expect((await priv("GET", "/api/v1/me", { "x-forwarded-host": OPEN })).status).toBe(200);
    expect(await answer(await at(OPEN, "GET", "/healthz", { "x-forwarded-host": PRIVATE }))).toEqual(notFound);
    expect(await answer(await at(OPEN, "GET", "/api/v1/me", { "x-forwarded-host": PRIVATE, cookie: cookie() }))).toEqual(notFound);
  });

  test("an old nested path redirects to the site, keeping the rest of the path", async () => {
    const deep = await at(OPEN, "GET", `/sites/games/${PUB}/pack/pack.toml?x=1`);
    expect(deep.status).toBe(301);
    expect(deep.headers.get("location")).toBe(`/sites/${PUB}/pack/pack.toml?x=1`);
    expect((await at(OPEN, "GET", `/sites/games/${PUB}`)).headers.get("location")).toBe(`/sites/${PUB}/`);
    expect(await answer(await at(OPEN, "GET", `/sites/games/other/`))).toEqual(notFound);
  });

  test("a site that stops being public stops being served at once", async () => {
    expect((await admin(PUB, "members")).status).toBe(200);
    expect(await answer(await at(OPEN, "GET", `/sites/${PUB}/`))).toEqual(notFound);
    expect(await answer(await at(OPEN, "GET", `/sites/${PUB}/play/big.bin`, { range: "bytes=0-9" }))).toEqual(notFound);
    expect(await answer(await at(OPEN, "GET", `/sites/${PUB}`))).toEqual(notFound);
    expect((await priv("GET", `/app/${PUB}/`)).status).toBe(200);
    expect((await admin(PUB, "public")).status).toBe(200);
    expect((await at(OPEN, "GET", `/sites/${PUB}/`)).status).toBe(200);
  });
});

describe("open origin (gateway)", () => {
  const PORT = 12600 + Math.floor(Math.random() * 400);
  const BASE = `http://127.0.0.1:${PORT}`;
  let proc: ReturnType<typeof Bun.spawn>;
  let dir: string;
  let notFound: Answer;

  const at = (host: string, method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    fetch(`${BASE}${path}`, { method, redirect: "manual", headers: { host, ...headers }, body });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-exposure-gw-"));
    const env = {
      ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir, WORLDS_DEV: "0", WORLDS_AUTH: "gateway", WORLDS_ROUTING: "path",
      WORLDS_BASE_DOMAIN: PRIVATE, WORLDS_PUBLIC_ORIGIN: `https://${PRIVATE}`, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0",
      WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", WORLDS_OPEN_HOST: OPEN, WORLDS_OPEN_SITES: GPUB,
    } as Record<string, string>;
    proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
    await waitUp(BASE);
    const token = mintOwner(env, OWNER);
    const form = new FormData();
    form.set("site", GPUB);
    form.set("bundle", await bundle({ "index.html": `<h1>gateway ${GPUB}</h1>` }), "bundle.tgz");
    const deployed = await at(PRIVATE, "POST", "/api/v1/deploy", { "x-auth-request-email": OWNER, "x-worlds-csrf": "1" }, form);
    if (deployed.status !== 200) throw new Error(`deploy failed: ${deployed.status} ${await deployed.text()}`);
    const flip = await at(PRIVATE, "PUT", `/api/v1/admin/sites/${GPUB}/visibility`,
      { authorization: `Bearer ${token}`, "content-type": "application/json" }, JSON.stringify({ visibility: "public" }));
    expect(flip.status).toBe(200);
    notFound = await answer(await at(OPEN, "GET", "/definitely-not-here"));
  });

  afterAll(async () => {
    proc?.kill();
    await rm(dir, { recursive: true, force: true });
  });

  test("a forged gateway header reaches nothing private on the open Host", async () => {
    expect((await at(PRIVATE, "GET", "/api/v1/me", { "x-auth-request-email": OWNER })).status).toBe(200);
    expect(notFound.status).toBe(404);
    expect(notFound.body).toBe("not found");
    const forged: Record<string, string>[] = [{}, { "x-auth-request-email": OWNER }, { "cf-access-authenticated-user-email": OWNER }];
    for (const headers of forged) {
      for (const path of ["/", "/healthz", "/api/v1/me", "/api/v1/sites", "/api/v1/universe", `/app/${GPUB}/`, "/mcp", "/auth/login", `/u/${GPUB}/x`, `/sites/${GPUB}/.world.json`]) {
        expect({ path, ...(await answer(await at(OPEN, "GET", path, headers))) }).toEqual({ path, ...notFound });
      }
      const page = await at(OPEN, "GET", `/sites/${GPUB}/`, headers);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain(`gateway ${GPUB}`);
      expect(page.headers.get("set-cookie")).toBeNull();
    }
  });
});

describe("no open host configured", () => {
  const PORT = 13100 + Math.floor(Math.random() * 400);
  const BASE = `http://127.0.0.1:${PORT}`;
  let proc: ReturnType<typeof Bun.spawn>;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-exposure-none-"));
    proc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: ROOT,
      env: { ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_ROUTING: "path",
             WORLDS_SESSION_SECRET: SECRET_KEY, WORLDS_BASE_DOMAIN: PRIVATE, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0",
             WORLDS_OPEN_HOST: "", WORLDS_OPEN_SITES: "" },
      stdout: "ignore",
      stderr: "ignore",
    });
    await waitUp(BASE);
  });

  afterAll(async () => {
    proc?.kill();
    await rm(dir, { recursive: true, force: true });
  });

  test("the open Host is just an unknown host", async () => {
    const res = await fetch(`${BASE}/sites/anything/`, { headers: { host: OPEN } });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("not found");
    expect(res.headers.get("x-content-type-options")).toBeNull();
    expect(res.headers.get("cache-control")).toBeNull();
  });
});

// Public collections on the open origin: reads, live updates and replay, for a public
// site's own `read: "public"` collections and nothing else.
describe("open origin reads", () => {
  const PORT = 13600 + Math.floor(Math.random() * 400);
  const BASE = `http://127.0.0.1:${PORT}`;
  const RPUB = `rpub-${RUN}`;
  const RSEC = `rsec-${RUN}`;
  const AUTHOR = `au${RUN}@x.test`;
  const CHOSEN = `ah${RUN}`;
  let proc: ReturnType<typeof Bun.spawn>;
  let dir: string;
  let token: string;
  let notFound: Answer;
  let pubDoc: { id: string };
  let beforeWiden = "";

  const exp = () => Date.now() + 3_600_000;
  const cookieOf = (email: string) => `__Host-world_session=${sealAs(SECRET_KEY, "session", { email, name: "N", picture: "", exp: exp() })}`;
  const at = (host: string, method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    fetch(`${BASE}${path}`, { method, redirect: "manual", headers: { host, ...headers }, body });
  const priv = (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    at(PRIVATE, method, path, { cookie: cookieOf(OWNER), "x-worlds-csrf": "1", ...headers }, body);
  const open = (path: string, site = RPUB, headers: Record<string, string> = {}, method = "GET") =>
    at(OPEN, method, path, { "x-worlds-site": site, ...headers });
  const admin = (site: string, visibility: string) =>
    at(PRIVATE, "PUT", `/api/v1/admin/sites/${site}/visibility`, { authorization: `Bearer ${token}`, "content-type": "application/json" }, JSON.stringify({ visibility }));
  const write = async (site: string, collection: string, data: object, cookie = cookieOf(OWNER)) => {
    const res = await priv("POST", `/api/v1/db/${collection}`, { "x-worlds-site": site, "content-type": "application/json", cookie }, JSON.stringify(data));
    expect(res.status).toBe(200);
    return (await res.json()) as { id: string; created_by: string };
  };
  // `as`: "token" deploys with the owner token, "cookie" with the owner's browser session.
  const deploy = async (site: string, collections: Record<string, object>, as: "token" | "cookie", allowWiden = false) => {
    const form = new FormData();
    form.set("site", site);
    if (allowWiden) form.set("allow_widen", "1");
    form.set("bundle", await bundle({ "index.html": `<h1>${site}</h1>`, ".world.json": JSON.stringify({ collections }) }), "bundle.tgz");
    const auth: Record<string, string> = as === "token" ? { authorization: `Bearer ${token}`, cookie: "" } : {};
    return priv("POST", "/api/v1/deploy", auth, form);
  };

  interface Client { ws: WebSocket; frames: Record<string, any>[]; closed: Promise<number>; send(f: object): void }
  const connect = (query: string): Promise<Client> => new Promise((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/v1/socket${query}`, { headers: { host: OPEN } } as never);
    const frames: Record<string, any>[] = [];
    let closedWith: (code: number) => void = () => {};
    const closed = new Promise<number>((r) => (closedWith = r));
    ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
    ws.onclose = (e) => { closedWith(e.code); fail(new Error(`socket refused (${e.code})`)); };
    ws.onopen = () => done({ ws, frames, closed, send: (f) => ws.send(JSON.stringify(f)) });
  });
  const frame = async (c: Client, pred: (f: Record<string, any>) => boolean, ms = 3000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(20)) {
      const f = c.frames.find(pred);
      if (f) return f;
    }
    throw new Error(`no matching frame in ${JSON.stringify(c.frames)}`);
  };
  const refused = (query: string) => connect(query).then((c) => { c.ws.close(); return false; }, () => true);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-open-reads-"));
    const env = {
      ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_ROUTING: "path",
      WORLDS_SESSION_SECRET: SECRET_KEY, GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret",
      WORLDS_BASE_DOMAIN: PRIVATE, WORLDS_PUBLIC_ORIGIN: `https://${PRIVATE}`, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0",
      WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", WORLDS_OPEN_HOST: OPEN, WORLDS_OPEN_ORIGIN: `http://${OPEN}`, WORLDS_OPEN_SITES: `${RPUB},${RSEC}`,
    } as Record<string, string>;
    proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
    await waitUp(BASE);
    token = mintOwner(env, OWNER);
    notFound = await answer(await at(OPEN, "GET", "/definitely-not-here"));

    expect((await deploy(RSEC, {}, "cookie")).status).toBe(200);
    expect((await admin(RSEC, "members")).status).toBe(200);
    await write(RSEC, "notes", { text: "launch codes" });

    const first = await deploy(RPUB, { pubcol: { read: "public" }, authored: { read: "public", expose_author: true } }, "token", true);
    expect(first.status).toBe(200);
    expect((await admin(RPUB, "public")).status).toBe(200);
    await write(RPUB, "sincol", { early: "written while private" });
    pubDoc = await write(RPUB, "pubcol", { n: 1 });
    await write(RPUB, "privcol", { secret: "private" });
    const me = await priv("PUT", "/api/v1/me", { cookie: cookieOf(AUTHOR), "content-type": "application/json" }, JSON.stringify({ handle: CHOSEN }));
    expect(me.status).toBe(200);
    await write(RPUB, "authored", { text: "signed" }, cookieOf(AUTHOR));
  });

  afterAll(async () => {
    proc?.kill();
    await rm(dir, { recursive: true, force: true });
  });

  test("a public collection lists and gets, without its author", async () => {
    const site = await open("/api/v1/site");
    expect(await site.json()).toEqual({ name: RPUB, url: `http://${OPEN}/sites/${RPUB}/`, status: "live" });
    const me = await open("/api/v1/me");
    expect(me.status).toBe(200);
    expect(await me.json()).toBeNull();

    const list = await (await open("/api/v1/db/pubcol")).json();
    expect(list.items).toHaveLength(1);
    expect(list.items[0].data).toEqual({ n: 1 });
    expect(list.items[0].created_by).toBeUndefined();
    const doc = await (await open(`/api/v1/db/pubcol/${pubDoc.id}`)).json();
    expect(doc.id).toBe(pubDoc.id);
    expect(doc.created_by).toBeUndefined();
    expect((await (await priv("GET", `/api/v1/db/pubcol/${pubDoc.id}`, { "x-worlds-site": RPUB })).json()).created_by).toBe("o");

    const collections = await (await open("/api/v1/db")).json();
    expect(collections.items.map((c: { name: string }) => c.name)).toEqual(["authored", "pubcol"]);
  });

  test("expose_author shows the author's chosen handle and nothing of their email", async () => {
    const res = await open("/api/v1/db/authored");
    const text = await res.text();
    expect(JSON.parse(text).items[0].created_by).toBe(CHOSEN);
    expect(text).not.toContain("x.test");
    expect(text).not.toContain(`au${RUN}"`);
  });

  test("everything else on the open API is the constant 404", async () => {
    const probes: [string, Response][] = [
      ["privcol list", await open("/api/v1/db/privcol")],
      ["sincol list", await open("/api/v1/db/sincol")],
      ["privcol get", await open(`/api/v1/db/privcol/${pubDoc.id}`)],
      ["secret site", await open("/api/v1/site", RSEC)],
      ["secret db", await open("/api/v1/db", RSEC)],
      ["secret notes", await open("/api/v1/db/notes", RSEC)],
      ["?site=secret", await open(`/api/v1/db/notes?site=${RSEC}`)],
      ["?site=self", await open(`/api/v1/db/pubcol?site=${RPUB}`)],
      ["no site", await at(OPEN, "GET", "/api/v1/db/pubcol")],
      ["home", await open("/api/v1/db/sites", "home")],
      ["HEAD", await open("/api/v1/db/pubcol", RPUB, {}, "HEAD")],
      ["uploads", await open("/api/v1/uploads")],
      ["docs", await open("/api/v1/docs")],
      ["sites", await open("/api/v1/sites")],
      ["cookie", await open("/api/v1/db/privcol", RPUB, { cookie: cookieOf(OWNER) })],
      ["bearer", await open("/api/v1/db/privcol", RPUB, { authorization: `Bearer ${token}` })],
    ];
    for (const [probe, res] of probes) {
      const got = await answer(res);
      if (probe === "HEAD") expect({ probe, status: got.status }).toEqual({ probe, status: 404 });
      else expect({ probe, ...got }).toEqual({ probe, ...notFound });
    }
    const bad = await open(`/api/v1/db/pubcol?filter=${encodeURIComponent("{nope")}`);
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe("invalid_request");
  });

  test("a socket streams a public collection and refuses every other frame", async () => {
    const a = await connect(`?site=${RPUB}`);
    const b = await connect(`?site=${RPUB}`);
    a.send({ op: "sub", id: "pub", kind: "db", collection: "pubcol" });
    await frame(a, (f) => f.op === "ack" && f.id === "pub");
    const created = await write(RPUB, "pubcol", { n: 2 });
    const ev = await frame(a, (f) => f.op === "event" && f.id === "pub");
    expect(ev.type).toBe("create");
    expect(ev.doc.id).toBe(created.id);
    expect(ev.doc.data).toEqual({ n: 2 });
    expect(ev.doc.created_by).toBeUndefined();
    beforeWiden = ev.cursor;

    const refusedFrames: [string, object][] = [
      ["privcol", { op: "sub", id: "x1", kind: "db", collection: "privcol" }],
      ["secret", { op: "sub", id: "x2", kind: "db", collection: "notes", site: RSEC }],
      ["home", { op: "sub", id: "x3", kind: "db", collection: "sites", site: "home" }],
      ["channel", { op: "sub", id: "x4", kind: "channel", channel: "lobby" }],
      ["doc", { op: "sub", id: "x5", kind: "doc", doc: "plan" }],
      ["platform", { op: "sub", id: "x6", kind: "platform" }],
      ["actors", { op: "sub", id: "x7", kind: "actors", channel: "a" }],
      ["pub", { op: "pub", id: "x8", channel: "lobby", payload: 1 }],
      ["ping", { op: "ping", id: "x9" }],
      ["doc_update", { op: "doc_update", id: "x10", epoch: 1, update: "" }],
    ];
    for (const [, f] of refusedFrames) b.send(f);
    for (const [label, f] of refusedFrames) {
      const got = await frame(b, (r) => r.id === (f as { id: string }).id);
      expect({ label, ...got } as Record<string, unknown>).toEqual({ label, op: "error", id: (f as { id: string }).id, error: { code: "not_found", message: "not found" } });
    }
    b.ws.send("not json");
    await frame(b, (f) => f.op === "error" && f.id === undefined);

    await write(RPUB, "privcol", { secret: "still private" });
    await write(RSEC, "notes", { text: "more codes" });
    expect((await deploy(`rother-${RUN}`, {}, "cookie")).status).toBe(200);
    await Bun.sleep(500);
    expect(a.frames.filter((f) => f.op === "event").map((f) => f.id)).toEqual(["pub"]);
    expect(b.frames.filter((f) => f.op !== "error")).toEqual([]);
    a.ws.close();
    b.ws.close();
  });

  test("a socket opens only for a servable site", async () => {
    expect(await refused(`?site=${RSEC}`)).toBe(true);
    expect(await refused("")).toBe(true);
    expect(await refused(`?site=nope-${RUN}`)).toBe(true);
    expect(await refused(`?site=home`)).toBe(true);
  });

  test("the SDK on the open origin reads, subscribes, and refuses what needs sign-in", async () => {
    const js = await Bun.file(join(ROOT, "sdk/worlds.js")).text();
    const warnings: unknown[][] = [];
    const assigned: string[] = [];
    const beacons: unknown[] = [];
    class OpenSocket extends WebSocket {
      constructor(url: string) {
        super(url.replace(`//${OPEN}`, `//127.0.0.1:${PORT}`), { headers: { host: OPEN } } as never);
      }
    }
    const sandbox: Record<string, unknown> = {
      WebSocket: OpenSocket,
      location: { protocol: "http:", host: OPEN, hostname: OPEN, pathname: `/sites/${RPUB}/`, href: `http://${OPEN}/sites/${RPUB}/`, assign: (u: string) => assigned.push(u) },
      performance, setTimeout, clearTimeout, setInterval, clearInterval,
      fetch: (url: string, init: RequestInit = {}) =>
        fetch(`${BASE}${url}`, { ...init, headers: { ...((init.headers ?? {}) as Record<string, string>), host: OPEN } }),
      document: undefined, addEventListener: () => {}, navigator: { sendBeacon: (...a: unknown[]) => beacons.push(a) },
      console: { ...console, warn: (...a: unknown[]) => warnings.push(a) },
    };
    sandbox.globalThis = {};
    const w = new Function(...Object.keys(sandbox), `${js}\nreturn globalThis.worlds;`)(...Object.values(sandbox)) as any;

    expect((await w.ready).name).toBe(RPUB);
    expect(w.site.url).toBe(`http://${OPEN}/sites/${RPUB}/`);
    expect(await w.me()).toBeNull();
    const page = await w.db.collection("pubcol").list({ sort: "n" });
    expect(page.items.map((d: { data: { n: number } }) => d.data.n)).toEqual([1, 2]);
    expect(await w.db.collection("privcol").list().catch((e: { code: string }) => e.code)).toBe("not_found");

    const seen: any[] = [];
    const stop = w.db.collection("pubcol").subscribe((ev: unknown) => seen.push(ev));
    w.ws.channel("lobby").subscribe(() => {});
    expect(await w.ws.ping().catch((e: { code: string }) => e.code)).toBe("forbidden");
    await Bun.sleep(300);
    const created = await write(RPUB, "pubcol", { n: 3 });
    for (const t0 = Date.now(); !seen.length && Date.now() - t0 < 3000;) await Bun.sleep(20);
    expect(seen[0].type).toBe("create");
    expect(seen[0].doc.id).toBe(created.id);
    expect(seen[0].doc.created_by).toBeUndefined();
    expect(warnings.some((a) => a.includes("forbidden"))).toBe(true);

    w.signIn();
    expect(assigned).toEqual([`/auth/login?rd=${encodeURIComponent(`/sites/${RPUB}/`)}`]);
    expect(beacons).toEqual([]);
    stop();
  });

  test("replay refuses cursors from before a collection became public", async () => {
    const plain = await deploy(RPUB, { pubcol: { read: "public" }, authored: { read: "public", expose_author: true }, sincol: { read: "public" } }, "token", true);
    expect(plain.status).toBe(200);

    const c = await connect(`?site=${RPUB}`);
    c.send({ op: "sub", id: "old", kind: "db", collection: "sincol", since: beforeWiden });
    expect(await frame(c, (f) => f.id === "old")).toEqual({ op: "error", id: "old", error: { code: "replay_expired", message: "cursor too old, re-list" } });

    c.send({ op: "sub", id: "live", kind: "db", collection: "sincol" });
    await frame(c, (f) => f.op === "ack" && f.id === "live");
    await write(RPUB, "sincol", { n: "after" });
    const after = await frame(c, (f) => f.op === "event" && f.id === "live");
    const later = await write(RPUB, "sincol", { n: "later" });

    const d = await connect(`?site=${RPUB}`);
    d.send({ op: "sub", id: "resume", kind: "db", collection: "sincol", since: after.cursor });
    await frame(d, (f) => f.op === "ack" && f.id === "resume");
    const replayed = d.frames.filter((f) => f.op === "event");
    expect(replayed.map((f) => f.doc.id)).toEqual([later.id]);
    expect(JSON.stringify(c.frames) + JSON.stringify(d.frames)).not.toContain("written while private");
    c.ws.close();
    d.ws.close();
  });

  test("a deploy that widens a collection needs an owner token and allow_widen", async () => {
    const rules = { pubcol: { read: "public" }, authored: { read: "public", expose_author: true }, sincol: { read: "public" } };
    for (const [as, allow] of [["token", false], ["cookie", true], ["cookie", false]] as const) {
      const res = await deploy(RPUB, { ...rules, widecol: { read: "public" } }, as, allow);
      expect({ as, allow, status: res.status }).toEqual({ as, allow, status: 403 });
      const message = (await res.json()).error.message;
      expect(message).toContain('"widecol" (read: public)');
      expect(message).toContain("allow_widen=1");
    }
    const anon = await deploy(RPUB, { ...rules, guestbook: { write: "anonymous" } }, "cookie", true);
    expect(anon.status).toBe(403);
    expect((await anon.json()).error.message).toContain('"guestbook" (write: anonymous)');

    await write(RPUB, "widecol", { hidden: true });
    expect(await answer(await open("/api/v1/db/widecol"))).toEqual(notFound);
    expect((await (await open("/api/v1/db")).json()).items.map((c: { name: string }) => c.name)).toEqual(["authored", "pubcol", "sincol"]);
  });

  test("a deploy that narrows a collection ends its subscriptions", async () => {
    const c = await connect(`?site=${RPUB}`);
    c.send({ op: "sub", id: "pub", kind: "db", collection: "pubcol" });
    c.send({ op: "sub", id: "sin", kind: "db", collection: "sincol" });
    await frame(c, (f) => f.op === "ack" && f.id === "sin");
    expect((await deploy(RPUB, { sincol: { read: "public" } }, "cookie")).status).toBe(200);
    expect(await frame(c, (f) => f.op === "error" && f.id === "pub")).toEqual({ op: "error", id: "pub", error: { code: "not_found", message: "not found" } });
    expect(await answer(await open("/api/v1/db/pubcol"))).toEqual(notFound);
    await write(RPUB, "pubcol", { n: 4 });
    await write(RPUB, "sincol", { n: "still streams" });
    await frame(c, (f) => f.op === "event" && f.id === "sin");
    await Bun.sleep(200);
    expect(c.frames.filter((f) => f.op === "event" && f.id === "pub")).toEqual([]);
    c.ws.close();
  });

  test("a site that stops being public closes its open sockets with 4403", async () => {
    const c = await connect(`?site=${RPUB}`);
    c.send({ op: "sub", id: "sin", kind: "db", collection: "sincol" });
    await frame(c, (f) => f.op === "ack" && f.id === "sin");
    expect((await admin(RPUB, "members")).status).toBe(200);
    expect(await c.closed).toBe(4403);
    expect(c.frames.at(-1)).toEqual({ op: "error", error: { code: "not_found", message: "not found" } });
    expect(await refused(`?site=${RPUB}`)).toBe(true);
    expect(await answer(await open("/api/v1/db/sincol"))).toEqual(notFound);
  });
});

describe("open origin writer tokens", () => {
  const PORT = 14100 + Math.floor(Math.random() * 400);
  const BASE = `http://127.0.0.1:${PORT}`;
  const WPUB = `wpub-${RUN}`;
  const WOTHER = `wother-${RUN}`;
  const BURST = 30;
  let proc: ReturnType<typeof Bun.spawn>;
  let dir: string;
  let owner: string;
  let notFound: Answer;
  let upsert: { id: string; token: string };
  let notesAll: { id: string; token: string };
  let all: { id: string; token: string };

  const exp = () => Date.now() + 3_600_000;
  const cookie = () => `__Host-world_session=${sealAs(SECRET_KEY, "session", { email: OWNER, name: "O", picture: "", exp: exp() })}`;
  const at = (host: string, method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    fetch(`${BASE}${path}`, { method, redirect: "manual", headers: { host, ...headers }, body });
  const priv = (method: string, path: string, site: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    at(PRIVATE, method, path, { cookie: cookie(), "x-worlds-csrf": "1", "x-worlds-site": site, "content-type": "application/json", ...headers }, body);
  const ownerApi = (method: string, path: string, body?: object) =>
    at(PRIVATE, method, path, { authorization: `Bearer ${owner}`, "x-worlds-csrf": "1", "content-type": "application/json" }, body ? JSON.stringify(body) : undefined);
  const deploy = async (site: string, collections: Record<string, object>) => {
    const form = new FormData();
    form.set("site", site);
    form.set("allow_widen", "1");
    form.set("bundle", await bundle({ "index.html": `<h1>${site}</h1>`, ".world.json": JSON.stringify({ collections }) }), "bundle.tgz");
    const res = await at(PRIVATE, "POST", "/api/v1/deploy", { authorization: `Bearer ${owner}`, "x-worlds-csrf": "1" }, form);
    if (res.status !== 200) throw new Error(`deploy failed: ${res.status} ${await res.text()}`);
    expect((await ownerApi("PUT", `/api/v1/admin/sites/${site}/visibility`, { visibility: "public" })).status).toBe(200);
  };
  const mint = async (collections: string[], ops: string[], label = "job", site = WPUB) => {
    const res = await ownerApi("POST", "/api/v1/admin/tokens", { site, collections, ops, label });
    expect(res.status).toBe(200);
    return (await res.json()) as { id: string; token: string };
  };
  const write = (method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) =>
    at(OPEN, method, path, {
      "x-worlds-site": WPUB, "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers,
    }, body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  const openGet = async (path: string, site = WPUB) => at(OPEN, "GET", path, { "x-worlds-site": site });
  const privItems = async (site: string, collection: string) =>
    ((await (await priv("GET", `/api/v1/db/${collection}`, site)).json()) as { items: { id: string; data: unknown; created_by: string }[] }).items;
  const rawSql = async (text: string, params: unknown[]) => {
    if (process.env.WORLDS_DB === "sqlite") {
      const db = new Database(join(dir, "worlds.sqlite"));
      db.query(text.replace(/\$\d+/g, "?")).run(...(params as never[]));
      db.close();
      return;
    }
    const db = new SQL(process.env.DATABASE_URL ?? "postgres://world:world@localhost:5499/world");
    await db.unsafe(text, params);
    await db.close();
  };

  interface Client { ws: WebSocket; frames: Record<string, any>[]; send(f: object): void }
  const connectSocket = (site: string): Promise<Client> => new Promise((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/v1/socket?site=${site}`, { headers: { host: OPEN } } as never);
    const frames: Record<string, any>[] = [];
    ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
    ws.onclose = (e) => fail(new Error(`socket refused (${e.code})`));
    ws.onopen = () => done({ ws, frames, send: (f) => ws.send(JSON.stringify(f)) });
  });
  const frame = async (c: Client, pred: (f: Record<string, any>) => boolean, ms = 3000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(20)) {
      const f = c.frames.find(pred);
      if (f) return f;
    }
    throw new Error(`no matching frame in ${JSON.stringify(c.frames)}`);
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-open-writers-"));
    const env = {
      ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_ROUTING: "path",
      WORLDS_SESSION_SECRET: SECRET_KEY, GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret",
      WORLDS_BASE_DOMAIN: PRIVATE, WORLDS_PUBLIC_ORIGIN: `https://${PRIVATE}`, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0",
      WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", WORLDS_OPEN_HOST: OPEN, WORLDS_OPEN_ORIGIN: `http://${OPEN}`, WORLDS_OPEN_SITES: `${WPUB},${WOTHER}`,
      WORLDS_OPEN_TOKEN_WRITES_PER_MIN: String(BURST),
    } as Record<string, string>;
    proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
    await waitUp(BASE);
    owner = mintOwner(env, OWNER);
    notFound = await answer(await at(OPEN, "GET", "/definitely-not-here"));

    await deploy(WPUB, {
      status: { read: "public", write: "token", fields: { players: { type: "number" } } },
      log: { read: "public", write: "token", max_bytes: 64 },
      guest: { read: "public", write: "token", create_only: true },
      authored: { read: "public", write: "token", expose_author: true },
    });
    await deploy(WOTHER, { status: { read: "public", write: "token" } });
    upsert = await mint(["status"], ["upsert"]);
    notesAll = await mint(["notes"], ["read", "create", "upsert", "patch", "delete"]);
    all = await mint(["status", "log", "guest", "authored"], ["create", "upsert", "patch", "delete"], "status-job");
  });

  afterAll(async () => {
    proc?.kill();
    await rm(dir, { recursive: true, force: true });
  });

  test("a writer token upserts; the open read and socket see it without an author", async () => {
    const c = await connectSocket(WPUB);
    c.send({ op: "sub", id: "s", kind: "db", collection: "status" });
    await frame(c, (f) => f.op === "ack" && f.id === "s");

    const first = await write("PUT", "/api/v1/db/status/now", upsert.token, { players: 3 });
    expect(first.status).toBe(200);
    const created = await first.json();
    expect(created.id).toBe("now");
    expect(created.created_by).toBeUndefined();
    const ev = await frame(c, (f) => f.op === "event" && f.id === "s");
    expect(ev.type).toBe("create");
    expect(ev.doc).toMatchObject({ id: "now", data: { players: 3 } });
    expect(ev.doc.created_by).toBeUndefined();

    expect((await write("PUT", "/api/v1/db/status/now", upsert.token, { players: 5 })).status).toBe(200);
    const update = await frame(c, (f) => f.op === "event" && f.id === "s" && f.type === "update");
    expect(update.doc.data).toEqual({ players: 5 });

    const read = await (await openGet("/api/v1/db/status/now")).json();
    expect(read.data).toEqual({ players: 5 });
    expect(read.created_by).toBeUndefined();
    expect((await privItems(WPUB, "status")).map((d) => d.created_by)).toEqual([`token:${upsert.id}`]);
    c.ws.close();
  });

  test("a good token outside its scope or rule gets the constant 404 and writes nothing", async () => {
    const probes: [string, Response][] = [
      ["POST", await write("POST", "/api/v1/db/status", upsert.token, { players: 1 })],
      ["PATCH", await write("PATCH", "/api/v1/db/status/now", upsert.token, { players: 1 })],
      ["DELETE", await write("DELETE", "/api/v1/db/status/now", upsert.token)],
      ["notes", await write("PUT", "/api/v1/db/notes/x", upsert.token, { players: 1 })],
      ["other site", await write("PUT", "/api/v1/db/status/now", upsert.token, { players: 1 }, { "x-worlds-site": WOTHER })],
      ["no site", await write("PUT", "/api/v1/db/status/now", upsert.token, { players: 1 }, { "x-worlds-site": "" })],
      ["?site=", await write("PUT", `/api/v1/db/status/now?site=${WPUB}`, upsert.token, { players: 1 })],
      ["increment", await write("POST", "/api/v1/db/status/now/increment", upsert.token, { field: "players" })],
      ["notes POST", await write("POST", "/api/v1/db/notes", notesAll.token, { text: "x" })],
      ["notes PUT", await write("PUT", "/api/v1/db/notes/x", notesAll.token, { text: "x" })],
      ["notes PATCH", await write("PATCH", "/api/v1/db/notes/x", notesAll.token, { text: "x" })],
      ["notes DELETE", await write("DELETE", "/api/v1/db/notes/x", notesAll.token)],
    ];
    for (const [probe, res] of probes) expect({ probe, ...(await answer(res)) }).toEqual({ probe, ...notFound });

    expect((await privItems(WPUB, "status")).map((d) => d.data)).toEqual([{ players: 5 }]);
    expect(await privItems(WPUB, "notes")).toEqual([]);
    expect(await privItems(WOTHER, "status")).toEqual([]);
  });

  test("a bad, revoked, expired or owner token is 401, and no token at all is a visitor's write", async () => {
    const revoked = await mint(["status"], ["upsert"]);
    expect((await ownerApi("DELETE", `/api/v1/admin/tokens/${revoked.id}`)).status).toBe(200);
    const expired = await mint(["status"], ["upsert"]);
    await rawSql("UPDATE tokens SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 60_000).toISOString(), expired.id]);
    const flipped = upsert.token.slice(0, -1) + (upsert.token.endsWith("A") ? "B" : "A");
    const visitor: [string, Response][] = [
      ["none PUT", await write("PUT", "/api/v1/db/status/now", null, { players: 1 })],
      ["none POST", await write("POST", "/api/v1/db/status", null, { players: 1 })],
      ["none DELETE", await write("DELETE", "/api/v1/db/status/now", null)],
    ];
    for (const [probe, res] of visitor) expect({ probe, ...(await answer(res)) }).toEqual({ probe, ...notFound });
    const cases: [string, Response][] = [
      ["garbage", await write("PUT", "/api/v1/db/status/now", "nope", { players: 1 })],
      ["wrong secret", await write("PUT", "/api/v1/db/status/now", flipped, { players: 1 })],
      ["revoked", await write("PUT", "/api/v1/db/status/now", revoked.token, { players: 1 })],
      ["expired", await write("PUT", "/api/v1/db/status/now", expired.token, { players: 1 })],
      ["owner", await write("PUT", "/api/v1/db/status/now", owner, { players: 1 })],
    ];
    for (const [label, res] of cases) {
      expect({ label, status: res.status }).toEqual({ label, status: 401 });
      expect((await res.json()).error.code).toBe("unauthorized");
    }
    expect((await privItems(WPUB, "status")).map((d) => d.data)).toEqual([{ players: 5 }]);
  });

  test("a writer token gets nothing on the private origin", async () => {
    const headers = { authorization: `Bearer ${all.token}`, "x-worlds-site": WPUB, "x-worlds-csrf": "1", "content-type": "application/json" };
    for (const [method, path] of [["GET", "/api/v1/db/status"], ["PUT", "/api/v1/db/status/now"], ["GET", "/api/v1/me"]] as const) {
      const res = await at(PRIVATE, method, path, headers, method === "PUT" ? JSON.stringify({ players: 9 }) : undefined);
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 401 });
    }
  });

  test("bodies are held to the rule and the size caps", async () => {
    const code = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code];
    expect(await code(await write("PUT", "/api/v1/db/status/typed", all.token, { players: "x" }))).toEqual([400, "invalid_request"]);
    expect(await code(await write("PUT", "/api/v1/db/status/typed", all.token, { nope: 1 }))).toEqual([400, "invalid_request"]);
    expect(await code(await write("PUT", "/api/v1/db/log/long", all.token, { text: "y".repeat(100) }))).toEqual([400, "invalid_request"]);
    expect(await code(await write("PUT", "/api/v1/db/log/long", all.token, "{not json"))).toEqual([400, "invalid_request"]);
    expect(await code(await write("PUT", "/api/v1/db/log/%20bad", all.token, { text: "x" }))).toEqual([400, "invalid_request"]);
    expect(await code(await write("PUT", "/api/v1/db/log/huge", all.token, { text: "z".repeat(300 * 1024) }))).toEqual([413, "payload_too_large"]);
    expect((await write("PATCH", "/api/v1/db/status/missing", all.token, { players: 1 })).status).toBe(404);
    expect((await privItems(WPUB, "log"))).toEqual([]);
    expect((await privItems(WPUB, "status")).map((d) => d.id)).toEqual(["now"]);
  });

  test("create_only lets a token create, never replace, patch or delete", async () => {
    expect((await write("PUT", "/api/v1/db/guest/a", all.token, { text: "first" })).status).toBe(200);
    expect((await write("POST", "/api/v1/db/guest", all.token, { text: "posted" })).status).toBe(200);
    for (const [method, body] of [["PUT", { text: "second" }], ["PATCH", { text: "second" }], ["DELETE", undefined]] as const) {
      expect({ method, ...(await answer(await write(method, "/api/v1/db/guest/a", all.token, body))) }).toEqual({ method, ...notFound });
    }
    expect((await (await openGet("/api/v1/db/guest/a")).json()).data).toEqual({ text: "first" });
  });

  test("expose_author shows a token's documents as token:<label>", async () => {
    const res = await write("POST", "/api/v1/db/authored", all.token, { text: "hi" });
    expect((await res.json()).created_by).toBe("token:status-job");
    const text = await (await openGet("/api/v1/db/authored")).text();
    expect(JSON.parse(text).items[0].created_by).toBe("token:status-job");
    expect(text).not.toContain(all.id);
    expect(text).not.toContain("x.test");
  });

  test("the patch and delete ops work for a token that has them", async () => {
    expect((await write("PATCH", "/api/v1/db/status/now", all.token, { players: 7 })).status).toBe(200);
    expect((await (await openGet("/api/v1/db/status/now")).json()).data).toEqual({ players: 7 });
    expect(await (await write("DELETE", "/api/v1/db/status/now", all.token)).json()).toEqual({ deleted: true, id: "now" });
    expect(await answer(await openGet("/api/v1/db/status/now"))).toMatchObject({ status: 404 });
  });

  test("each token has its own write rate limit", async () => {
    const burst = await mint(["status"], ["upsert"], "burst");
    for (let i = 0; i < BURST; i++) expect((await write("PUT", "/api/v1/db/status/burst", burst.token, { players: i })).status).toBe(200);
    const over = await write("PUT", "/api/v1/db/status/burst", burst.token, { players: -1 });
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBeTruthy();
    expect((await over.json()).error.code).toBe("rate_limited");
    expect((await write("PUT", "/api/v1/db/status/other", upsert.token, { players: 1 })).status).toBe(200);
  });

  test("on the private origin PUT replaces, or creates under that id", async () => {
    const put = (id: string, data: object, headers: Record<string, string> = {}) =>
      priv("PUT", `/api/v1/db/keys/${id}`, WPUB, headers, JSON.stringify(data));
    const made = await put("k1", { v: 1 });
    expect(made.status).toBe(200);
    expect(await made.json()).toMatchObject({ id: "k1", data: { v: 1 }, created_by: "o" });
    const replaced = await (await put("k1", { w: 2 })).json();
    expect(replaced.data).toEqual({ w: 2 });
    expect(await privItems(WPUB, "keys")).toHaveLength(1);
    const guarded = await put("k2", { v: 1 }, { "if-unmodified-since-version": new Date().toISOString() });
    expect(guarded.status).toBe(404);
    expect((await put("..bad", { v: 1 })).status).toBe(400);
    expect(await privItems(WPUB, "keys")).toHaveLength(1);
  });
});

// The SDK's open-origin detection leaves every platform-origin page as it was.
describe("sdk origin detection", () => {
  const load = (host: string, pathname: string, answer: object) => {
    const js = require("node:fs").readFileSync(join(ROOT, "sdk/worlds.js"), "utf8") as string;
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const beacons: string[] = [];
    const sandbox: Record<string, unknown> = {
      WebSocket: undefined,
      location: { protocol: "https:", host, hostname: host, pathname, href: `https://${host}${pathname}`, assign: () => {} },
      performance, setTimeout, clearTimeout, setInterval, clearInterval,
      fetch: async (url: string, init: RequestInit = {}) => {
        calls.push({ url, headers: { ...((init.headers ?? {}) as Record<string, string>) } });
        return Response.json(url === "/api/v1/site" ? answer : { email: "a@x.test", handle: "a", name: "A", avatar_url: "" });
      },
      document: undefined, addEventListener: () => {}, console,
      navigator: { sendBeacon: (_u: string, b: Blob) => { void b.text().then((t) => beacons.push(JSON.parse(t).site)); return true; } },
    };
    sandbox.globalThis = {};
    const w = new Function(...Object.keys(sandbox), `${js}\nreturn globalThis.worlds;`)(...Object.values(sandbox)) as any;
    return { w, calls, beacons };
  };

  test("a path-mode page asks for its site once, with its own header", async () => {
    const { w, calls, beacons } = load(PRIVATE, "/app/foo/", { name: "foo", url: `https://${PRIVATE}/app/foo/`, status: "live" });
    expect((await w.ready).name).toBe("foo");
    expect((await w.me()).handle).toBe("a");
    await Bun.sleep(10);
    expect(calls.map((c) => [c.url, c.headers["x-worlds-site"]])).toEqual([["/api/v1/site", "foo"], ["/api/v1/me", "foo"]]);
    expect(beacons).toEqual(["foo"]);
  });

  test("a subdomain page under sites/ stays on the platform origin", async () => {
    const host = `bar.${PRIVATE}`;
    const { w, calls, beacons } = load(host, "/sites/foo/", { name: "bar", url: `https://${host}`, status: "live" });
    expect((await w.ready).name).toBe("bar");
    expect((await w.me()).handle).toBe("a");
    await Bun.sleep(10);
    expect(calls.at(-1)).toEqual({ url: "/api/v1/me", headers: { "x-worlds-csrf": "1" } });
    expect(beacons).toEqual(["bar"]);
  });
});

describe("open origin import graph", () => {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const reach = async (entry: string): Promise<Set<string>> => {
    const seen = new Set<string>();
    const walk = async (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const deps = transpiler.scanImports(await Bun.file(file).text()).map((i) => i.path).filter((p) => p.startsWith("."));
      for (const dep of deps) {
        const base = resolve(dirname(file), dep);
        const candidates = [base, `${base}.ts`, join(base, "index.ts")];
        const found = (await Promise.all(candidates.map(async (c) => ((await Bun.file(c).exists()) && c.endsWith(".ts") ? c : null)))).find(Boolean);
        if (!found) throw new Error(`unresolved import ${dep} in ${file}`);
        await walk(found);
      }
    };
    await walk(resolve(ROOT, entry));
    return new Set([...seen].map((f) => f.slice(resolve(ROOT, "server").length + 1)));
  };
  const FORBIDDEN = ["auth.ts", "identity.ts", "tokens.ts", "mcp.ts", "ws.ts", "sharing.ts", "ownership.ts", "access.ts", "profile.ts", "sites.ts", "assets.ts", "rules.ts", "dbapi.ts"];

  test("the open handler reaches no module that reads an identity", async () => {
    const files = await reach("server/open/index.ts");
    for (const f of ["open/static.ts", "open/api.ts", "open/ws.ts", "open/write.ts", "dbquery.ts", "docwrite.ts", "tokenstore.ts"]) expect(files.has(f)).toBe(true);
    expect(FORBIDDEN.filter((f) => files.has(f))).toEqual([]);
  });

  test("the walk does find them from the private handler", async () => {
    const files = await reach("server/index.ts");
    for (const f of ["auth.ts", "identity.ts", "tokens.ts", "mcp.ts", "ws.ts", "sharing.ts", "ownership.ts", "open/index.ts"]) expect(files.has(f)).toBe(true);
  });
});
