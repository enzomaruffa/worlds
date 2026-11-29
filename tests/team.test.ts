import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { Database } from "bun:sqlite";

// The knobs a company install sets: WORLDS_PUBLIC_SITES, WORLDS_DEFAULT_VISIBILITY and
// WORLDS_OWNER_BACKFILL_DOMAIN.

const RUN = Date.now().toString(36);
const ROOT = new URL("..", import.meta.url).pathname;
const SECRET = "team-secret";
const HOST = "team.test";

async function bundle(files: Record<string, string>): Promise<Blob> {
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

const renderToken = (site: string, secret = SECRET) => sealAs(secret, "render", { render: true, site, exp: Date.now() + 60_000 });

// A gateway-mode, path-routed server like a company install behind an identity proxy.
function gatewayServer(port: number, extra: Record<string, string>) {
  const base = `http://127.0.0.1:${port}`;
  let proc: ReturnType<typeof Bun.spawn>;
  let dir: string;
  let env: Record<string, string>;

  const at = (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    fetch(`${base}${path}`, { method, redirect: "manual", headers: { host: HOST, ...headers }, body });
  const as = (email: string, extraHeaders: Record<string, string> = {}) =>
    ({ "cf-access-authenticated-user-email": email, "x-worlds-csrf": "1", ...extraHeaders });

  return {
    at,
    as,
    env: () => env,
    async start() {
      dir = await mkdtemp(join(tmpdir(), "worlds-team-"));
      env = {
        ...process.env, WORLDS_PORT: String(port), WORLDS_DATA_DIR: dir, WORLDS_DEV: "0", WORLDS_AUTH: "gateway", WORLDS_ROUTING: "path",
        WORLDS_BASE_DOMAIN: HOST, WORLDS_PUBLIC_ORIGIN: `https://${HOST}`, WORLDS_SESSION_SECRET: SECRET, WORLDS_DISABLE_WORKERS: "1",
        WORLDS_SEED: "0", WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", WORLDS_OWNER_BACKFILL_DOMAIN: "", WORLDS_OPEN_HOST: "",
        WORLDS_OPEN_SITES: "", WORLDS_DEFAULT_VISIBILITY: "", WORLDS_PUBLIC_SITES: "", ...extra,
      } as Record<string, string>;
      proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
      await waitUp(base);
    },
    async deploy(site: string, email: string) {
      const form = new FormData();
      form.set("site", site);
      form.set("bundle", await bundle({ "index.html": `<h1>page ${site}</h1>` }), "bundle.tgz");
      const res = await at("POST", "/api/v1/deploy", as(email), form);
      if (res.status !== 200) throw new Error(`deploy failed: ${res.status} ${await res.text()}`);
    },
    async stop() {
      proc?.kill();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("WORLDS_PUBLIC_SITES=off (gateway, path routing)", () => {
  const OWNER = `owner${RUN}@team.test`;
  const SITE = `team-${RUN}`;
  const OTHER = `team-${RUN}-other`;
  const srv = gatewayServer(16100 + Math.floor(Math.random() * 400), { WORLDS_PUBLIC_SITES: "off" });
  let token: string;

  beforeAll(async () => {
    await srv.start();
    token = mintOwner(srv.env(), OWNER);
    await srv.deploy(SITE, OWNER);
    await srv.deploy(OTHER, OWNER);
    const up = new FormData();
    up.set("file", new Blob(["hello"]), "x.txt");
    expect((await srv.at("POST", "/api/v1/uploads", srv.as(OWNER, { "x-worlds-site": SITE }), up)).status).toBe(200);
  });
  afterAll(() => srv.stop());

  test("a request without the proxy's header gets a 401 everywhere but the health check", async () => {
    const paths = ["/", `/app/${SITE}/`, `/app/${OTHER}/`, `/u/${SITE}/x.txt`, "/api/v1/me", "/api/v1/sites", `/api/v1/sites/${SITE}`,
      "/api/v1/universe", "/api/v1/socket", "/mcp", "/worlds.js", "/llms.txt", `/@owner${RUN}`, "/app/docs/"];
    for (const path of paths) {
      const res = await srv.at("GET", path);
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
      expect(await res.text()).not.toContain(`page ${SITE}`);
    }
    expect((await srv.at("POST", "/api/v1/db/notes", { "x-worlds-csrf": "1", "x-worlds-site": SITE, "content-type": "application/json" }, "{}")).status).toBe(401);
    expect((await srv.at("GET", "/healthz")).status).toBe(200);

    const page = await srv.at("GET", `/app/${SITE}/`, srv.as(OWNER));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`page ${SITE}`);
    expect((await srv.at("GET", `/u/${SITE}/x.txt`, srv.as(OWNER))).status).toBe(200);
  });

  test("an invalid bearer without the header is refused too", async () => {
    expect((await srv.at("GET", `/app/${SITE}/`, { authorization: "Bearer wt_nope_nope" })).status).toBe(401);
    expect((await srv.at("GET", "/api/v1/me", { authorization: `Bearer ${token}` })).status).toBe(200);
  });

  test("public visibility is refused; members and restricted still work", async () => {
    const put = (visibility: string) => srv.at("PUT", `/api/v1/admin/sites/${SITE}/visibility`,
      { authorization: `Bearer ${token}`, "content-type": "application/json" }, JSON.stringify({ visibility }));
    const pub = await put("public");
    expect(pub.status).toBe(403);
    expect((await pub.json()).error.message).toContain("WORLDS_PUBLIC_SITES=off");
    expect((await (await put("members")).json()).visibility).toBe("members");
    expect((await (await put("restricted")).json()).visibility).toBe("restricted");
  });

  test("writer tokens can't be created; owner tokens still list", async () => {
    const created = await srv.at("POST", "/api/v1/admin/tokens", { authorization: `Bearer ${token}`, "content-type": "application/json" },
      JSON.stringify({ site: SITE, label: "w", collections: ["notes"], ops: ["create"] }));
    expect(created.status).toBe(404);
    expect((await created.json()).error.code).toBe("not_found");
    const list = await srv.at("GET", "/api/v1/admin/tokens", { authorization: `Bearer ${token}` });
    expect(list.status).toBe(200);
    expect((await list.json()).items.every((t: { kind: string }) => t.kind === "owner")).toBe(true);
  });

  test("the screenshot browser on loopback gets a read-only session for the one restricted site it captures", async () => {
    const shot = await srv.at("GET", `/app/${SITE}/?__render=${renderToken(SITE)}`);
    expect(shot.status).toBe(302);
    expect(shot.headers.get("location")).toBe(`/app/${SITE}/`);
    const cookie = (shot.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie).toStartWith("world_snapshot=");

    const page = await srv.at("GET", `/app/${SITE}/`, { cookie });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`page ${SITE}`);
    expect((await srv.at("GET", `/api/v1/sites/${SITE}`, { cookie })).status).toBe(200);
    expect((await srv.at("GET", `/app/${OTHER}/`, { cookie })).status).toBe(404);
    expect((await srv.at("GET", `/api/v1/sites/${OTHER}`, { cookie })).status).toBe(404);
    const write = await srv.at("POST", "/api/v1/db/notes", { cookie, "x-worlds-csrf": "1", "x-worlds-site": SITE, "content-type": "application/json" }, "{}");
    expect(write.status).toBe(403);
    expect((await write.json()).error.message).toContain("read-only");
    expect((await srv.at("GET", "/api/v1/socket", { cookie })).status).toBe(403);

    expect((await srv.at("GET", `/app/${SITE}/?__render=${renderToken(SITE, "wrong-secret")}`)).status).toBe(401);
    const forged = sealAs("wrong-secret", "snapshot", { email: "snapshot@worlds.local", name: "s", picture: "", site: SITE, exp: Date.now() + 60_000 });
    expect((await srv.at("GET", `/app/${SITE}/`, { cookie: `world_snapshot=${forged}` })).status).toBe(401);
  });
});

describe("gateway mode with public sites on (the default)", () => {
  const OWNER = `gwon${RUN}@team.test`;
  const MEMBERS = `gwon-${RUN}`;
  const RESTRICTED = `gwon-${RUN}-r`;
  const srv = gatewayServer(16600 + Math.floor(Math.random() * 400), {});

  beforeAll(async () => {
    await srv.start();
    const token = mintOwner(srv.env(), OWNER);
    await srv.deploy(MEMBERS, OWNER);
    await srv.deploy(RESTRICTED, OWNER);
    const flip = await srv.at("PUT", `/api/v1/admin/sites/${MEMBERS}/visibility`,
      { authorization: `Bearer ${token}`, "content-type": "application/json" }, JSON.stringify({ visibility: "members" }));
    expect(flip.status).toBe(200);
  });
  afterAll(() => srv.stop());

  test("a header-less request still sees what a member would, and new sites start restricted", async () => {
    expect((await srv.at("GET", `/app/${MEMBERS}/`)).status).toBe(200);
    expect((await srv.at("GET", `/app/${RESTRICTED}/`)).status).toBe(404);
  });

  test("the screenshot browser can capture a restricted site", async () => {
    const shot = await srv.at("GET", `/app/${RESTRICTED}/?__render=${renderToken(RESTRICTED)}`);
    expect(shot.status).toBe(302);
    const cookie = (shot.headers.get("set-cookie") ?? "").split(";")[0]!;
    const page = await srv.at("GET", `/app/${RESTRICTED}/`, { cookie });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`page ${RESTRICTED}`);
  });

  test("the proxy's header wins over a snapshot cookie", async () => {
    const shot = await srv.at("GET", `/app/${RESTRICTED}/?__render=${renderToken(RESTRICTED)}`);
    const cookie = (shot.headers.get("set-cookie") ?? "").split(";")[0]!;
    const me = await srv.at("GET", "/api/v1/me", { cookie, ...srv.as(`someone${RUN}@team.test`) });
    expect((await me.json()).handle).toBe(`someone${RUN}`);
    expect((await srv.at("GET", `/app/${RESTRICTED}/`, { cookie, ...srv.as(`someone${RUN}@team.test`) })).status).toBe(404);
  });
});

describe("WORLDS_DEFAULT_VISIBILITY=members", () => {
  const OWNER = `vis${RUN}@team.test`;
  const PEER = `peer${RUN}@team.test`;
  const SITE = `vis-${RUN}`;
  const srv = gatewayServer(17100 + Math.floor(Math.random() * 400), { WORLDS_DEFAULT_VISIBILITY: "members", WORLDS_PUBLIC_SITES: "off" });

  beforeAll(async () => {
    await srv.start();
    await srv.deploy(SITE, OWNER);
  });
  afterAll(() => srv.stop());

  test("a new site is visible to every member, and a redeploy keeps its visibility", async () => {
    const res = await srv.at("GET", `/api/v1/sites/${SITE}`, srv.as(PEER));
    expect(res.status).toBe(200);
    expect((await srv.at("GET", `/app/${SITE}/`, srv.as(PEER))).status).toBe(200);
    const token = mintOwner(srv.env(), OWNER);
    const put = await srv.at("PUT", `/api/v1/admin/sites/${SITE}/visibility`,
      { authorization: `Bearer ${token}`, "content-type": "application/json" }, JSON.stringify({ visibility: "restricted" }));
    expect(put.status).toBe(200);
    await srv.deploy(SITE, OWNER);
    expect((await srv.at("GET", `/api/v1/sites/${SITE}`, srv.as(PEER))).status).toBe(404);
  });
});

describe("WORLDS_OWNER_BACKFILL_DOMAIN (own server, restarted with owner env)", () => {
  const PORT = 17600 + Math.floor(Math.random() * 400);
  const BASE = `http://localhost:${PORT}`;
  const SITE = `obd-${RUN}`;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let dir: string;

  async function boot(env: Record<string, string> = {}) {
    if (proc) { proc.kill(); await proc.exited; }
    proc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: ROOT,
      env: { ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir, WORLDS_DEV: "1", WORLDS_DISABLE_WORKERS: "1",
             WORLDS_SEED: "0", WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", WORLDS_OWNER_BACKFILL_DOMAIN: "", ...env },
      stdout: "ignore", stderr: "ignore",
    });
    await waitUp(BASE);
  }

  // Straight to the database the server uses, to fake rows from before owner emails existed.
  async function rawSql(text: string, params: unknown[]): Promise<Record<string, unknown>[]> {
    if (process.env.WORLDS_DB === "sqlite") {
      const db = new Database(join(dir, "worlds.sqlite"));
      db.exec("PRAGMA busy_timeout = 5000");
      const rows = db.query(text.replace(/\$(\d+)/g, "?$1")).all(...(params as never[])) as Record<string, unknown>[];
      db.close();
      return rows;
    }
    const db = new SQL(process.env.DATABASE_URL ?? "postgres://world:world@localhost:5499/world");
    const rows = (await db.unsafe(text, params)) as Record<string, unknown>[];
    await db.close();
    return [...rows];
  }

  const deploy = async (site: string, email: string) => {
    const form = new FormData();
    form.set("site", site);
    form.set("bundle", await bundle({ "index.html": `<h1>${site}</h1>` }), "bundle.tgz");
    return fetch(`${BASE}/api/v1/deploy`, {
      method: "POST", body: form,
      headers: { host: "home.worlds.localhost", "x-worlds-csrf": "1", "x-auth-request-email": email },
    });
  };
  const ownerOf = async (site: string) => (await rawSql("SELECT owner_email FROM sites WHERE name = $1", [site]))[0]?.owner_email ?? null;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-owner-domain-"));
    await boot();
  });
  afterAll(async () => { proc?.kill(); await rm(dir, { recursive: true, force: true }); });

  test("fills only missing owners from plain creators, after the explicit pairs, and never replaces one", async () => {
    const L = `l${RUN}`;
    const K = `k${RUN}`;
    const P = `p${RUN}`;
    const sites = { legacy: `${SITE}-legacy`, kept: `${SITE}-kept`, pair: `${SITE}-pair`, odd: `${SITE}-odd`, seeded: `${SITE}-seeded` };
    expect((await deploy(sites.legacy, `${L}@x.test`)).status).toBe(200);
    expect((await deploy(sites.kept, `${K}@other.test`)).status).toBe(200);
    expect((await deploy(sites.pair, `${P}@x.test`)).status).toBe(200);
    expect((await deploy(sites.odd, `${L}@x.test`)).status).toBe(200);
    expect((await deploy(sites.seeded, `${L}@x.test`)).status).toBe(200);
    for (const s of [sites.legacy, sites.pair]) await rawSql("UPDATE sites SET owner_email = NULL WHERE name = $1", [s]);
    await rawSql("UPDATE sites SET owner_email = NULL, creator = $2 WHERE name = $1", [sites.odd, "Odd Creator"]);
    await rawSql("UPDATE sites SET owner_email = NULL, creator = $2 WHERE name = $1", [sites.seeded, "world"]);
    expect((await deploy(sites.legacy, `${L}@x.test`)).status).toBe(403);

    const env = { WORLDS_OWNER_BACKFILL_DOMAIN: " @X.test ", WORLDS_OWNER_BACKFILL: `${P}:${P}@elsewhere.test` };
    await boot(env);
    expect(await ownerOf(sites.legacy)).toBe(`${L}@x.test`);
    expect(await ownerOf(sites.kept)).toBe(`${K}@other.test`);
    expect(await ownerOf(sites.pair)).toBe(`${P}@elsewhere.test`);
    expect(await ownerOf(sites.odd)).toBeNull();
    expect(await ownerOf(sites.seeded)).toBeNull();
    expect((await deploy(sites.legacy, `${L}@x.test`)).status).toBe(200);
    expect((await deploy(sites.kept, `${K}@x.test`)).status).toBe(403);
    expect((await deploy(sites.pair, `${P}@x.test`)).status).toBe(403);

    await boot({ WORLDS_OWNER_BACKFILL_DOMAIN: "y.test" });
    expect(await ownerOf(sites.legacy)).toBe(`${L}@x.test`);
  });
});

describe("team knobs refuse a bad value at boot", () => {
  test("each bad or conflicting setting fails to start with a message naming it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "worlds-team-boot-"));
    const base = { ...process.env, WORLDS_PORT: "1", WORLDS_DATA_DIR: dir, WORLDS_DEV: "1", WORLDS_OPEN_HOST: "", WORLDS_OPEN_SITES: "",
                   WORLDS_PUBLIC_SITES: "", WORLDS_DEFAULT_VISIBILITY: "", WORLDS_OWNER_BACKFILL_DOMAIN: "" } as Record<string, string>;
    const cases: [Record<string, string>, string][] = [
      [{ WORLDS_PUBLIC_SITES: "off", WORLDS_OPEN_HOST: "open.test" }, "WORLDS_PUBLIC_SITES=off"],
      [{ WORLDS_PUBLIC_SITES: "off", WORLDS_OPEN_SITES: "x" }, "WORLDS_PUBLIC_SITES=off"],
      [{ WORLDS_PUBLIC_SITES: "no" }, "must be on or off"],
      [{ WORLDS_DEFAULT_VISIBILITY: "public" }, "must be members or restricted"],
      [{ WORLDS_OWNER_BACKFILL_DOMAIN: "not a domain" }, "WORLDS_OWNER_BACKFILL_DOMAIN"],
      [{ WORLDS_OWNER_BACKFILL_DOMAIN: "x@y.test" }, "WORLDS_OWNER_BACKFILL_DOMAIN"],
    ];
    for (const [extra, message] of cases) {
      const r = Bun.spawnSync(["bun", "server/index.ts"], { cwd: ROOT, env: { ...base, ...extra }, timeout: 15_000 });
      expect({ extra, failed: r.exitCode !== 0, has: r.stderr.toString().includes(message) }).toEqual({ extra, failed: true, has: true });
    }
    await rm(dir, { recursive: true, force: true });
  });
});
