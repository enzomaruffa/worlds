import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import * as Y from "yjs";

// Restricted sites: everything about one is invisible to a member who can't view it.
// Two servers: dev mode on subdomain routing (identity from x-auth-request-email), and
// google mode on path routing for the screenshot session and the path-mode surfaces.

const RUN = Date.now().toString(36);
const A = "a@x.test";
const B = "b@x.test";
const C = "c@x.test";
const SITE = `croma-${RUN}`;
const GHOST = `croma-${RUN}-none`;
const ROOT = new URL("..", import.meta.url).pathname;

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

// A socket that records every frame and can wait for one.
interface Sock {
  ws: WebSocket;
  frames: any[];
  closed: Promise<number>;
  next(pred: (f: any) => boolean, ms?: number): Promise<any>;
  send(f: object): void;
}

function socket(url: string, headers: Record<string, string>): Promise<Sock | null> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { protocols: ["worlds.v1"], headers } as never);
    const frames: any[] = [];
    const waiters: { pred: (f: any) => boolean; done: (f: any) => void }[] = [];
    let onClose: (code: number) => void = () => {};
    const closed = new Promise<number>((r) => (onClose = r));
    const timer = setTimeout(() => { ws.close(); resolve(null); }, 3000);
    ws.onmessage = (m) => {
      const f = JSON.parse(String(m.data));
      frames.push(f);
      for (const w of [...waiters]) if (w.pred(f)) { waiters.splice(waiters.indexOf(w), 1); w.done(f); }
    };
    ws.onopen = () => {
      clearTimeout(timer);
      resolve({
        ws,
        frames,
        closed,
        send: (f) => ws.send(JSON.stringify(f)),
        next: (pred, ms = 3000) => {
          const seen = frames.find(pred);
          if (seen) return Promise.resolve(seen);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("no matching frame")), ms);
            waiters.push({ pred, done: (f) => { clearTimeout(t); res(f); } });
          });
        },
      });
    };
    ws.onclose = (e) => { clearTimeout(timer); onClose(e.code); resolve(null); };
  });
}

describe("restricted sites (dev, subdomain routing)", () => {
  const PORT = 11100 + Math.floor(Math.random() * 400);
  const BASE = `http://localhost:${PORT}`;
  let proc: ReturnType<typeof Bun.spawn>;
  let dir: string;
  let env: Record<string, string>;
  let tokenA: string;
  let tokenB: string;
  let tokenC: string;
  let docId: string;
  let feed: Sock;
  const open: Sock[] = [];

  const at = (method: string, path: string, email: string, opts: { site?: string; body?: unknown; form?: FormData; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = {
      host: `${opts.site ?? "home"}.worlds.localhost`,
      "x-worlds-csrf": "1",
      "x-auth-request-email": email,
      ...(opts.headers ?? {}),
    };
    let body: BodyInit | undefined = opts.form;
    if (opts.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opts.body); }
    return fetch(`${BASE}${path}`, { method, headers, body });
  };
  const admin = (method: string, path: string, token: string, body?: unknown) =>
    fetch(`${BASE}/api/v1/admin/sites/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const mcp = async (email: string, name: string, args: Record<string, unknown>) => {
    const r = await (await at("POST", "/mcp", email, { body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } })).json();
    return r.result as { isError?: boolean; content: { text: string }[] };
  };
  const sock = async (email: string, site = "home") => {
    const s = await socket(`ws://localhost:${PORT}/api/v1/socket`, { host: `${site}.worlds.localhost`, "x-auth-request-email": email });
    if (s) open.push(s);
    return s;
  };
  const visits = async () => (await (await at("GET", `/api/v1/sites/${SITE}`, A)).json()).visits_30d as number;
  const err = async (res: Response) => ({ status: res.status, error: (await res.json()).error });
  const deploy = async (site: string, email: string) => {
    const form = new FormData();
    form.set("site", site);
    form.set("bundle", await bundle({ "index.html": `<h1>${site}</h1>` }), "bundle.tgz");
    const res = await at("POST", "/api/v1/deploy", email, { form });
    if (res.status !== 200) throw new Error(`deploy failed: ${res.status} ${await res.text()}`);
  };
  // Straight to the server's database, so the change never reaches its access sweep.
  const rawSql = async (text: string, params: unknown[]) => {
    const url = env.DATABASE_URL ?? "";
    const kind = env.WORLDS_DB ?? (/^(sqlite:|file:|\.?\/|[^:]+\.(db|sqlite3?)$)/.test(url) ? "sqlite" : "postgres");
    if (kind === "sqlite") {
      const file = !url || /^[a-z+]+:\/\//.test(url) ? "worlds.sqlite" : url.replace(/^(sqlite|file):(\/\/)?/, "");
      const db = new Database(isAbsolute(file) ? file : join(dir, file));
      db.exec("PRAGMA busy_timeout = 5000");
      db.query(text.replace(/\$\d+/g, "?")).run(...(params as never[]));
      db.close();
      return;
    }
    const db = new SQL(url || "postgres://world:world@localhost:5499/world");
    await db.unsafe(text, params);
    await db.close();
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-restricted-"));
    env = {
      ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir, WORLDS_DEV: "1", WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0",
      WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", WORLDS_OPEN_SITES: "", STUB_TOKEN: "x",
      WORLDS_CONNECTORS: JSON.stringify([{ name: "linear", url: "http://localhost:1/mcp", token_env: "STUB_TOKEN", sites: { [SITE]: { tools: ["create_issue"] } } }]),
    } as Record<string, string>;
    proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
    await waitUp(BASE);
    tokenA = mintOwner(env, A);
    tokenB = mintOwner(env, B);
    tokenC = mintOwner(env, C);

    // c watches the registry from before the site exists.
    feed = (await sock(C))!;
    feed.send({ op: "sub", id: "reg", kind: "db", site: "home", collection: "sites" });
    await feed.next((f) => f.op === "ack" && f.id === "reg");

    const form = new FormData();
    form.set("site", SITE);
    form.set("bundle", await bundle({ "index.html": `<h1>secret ${SITE}</h1>` }), "bundle.tgz");
    const deployed = await at("POST", "/api/v1/deploy", A, { form });
    if (deployed.status !== 200) throw new Error(`deploy failed: ${deployed.status} ${await deployed.text()}`);

    expect((await admin("POST", `${SITE}/shares`, tokenA, { email: " B@X.test " })).status).toBe(200);
    docId = (await (await at("POST", "/api/v1/db/notes", A, { site: SITE, body: { text: "launch codes" } })).json()).id;
    const up = new FormData();
    up.set("file", new Blob(["shh"]), "x.txt");
    expect((await at("POST", "/api/v1/uploads", A, { site: SITE, form: up })).status).toBe(200);
    const y = new Y.Doc();
    y.get("root", Y.XmlText).insert(0, "plan");
    expect((await at("POST", "/api/v1/docs/plan/updates", A, { site: SITE, body: { epoch: 1, update: Buffer.from(Y.encodeStateAsUpdate(y)).toString("base64") } })).status).toBe(200);
  });

  afterAll(async () => {
    for (const s of open) s.ws.close();
    proc?.kill();
    await rm(dir, { recursive: true, force: true });
  });

  test("a new site starts restricted, with its shares", async () => {
    const res = await admin("GET", `${SITE}/access`, tokenA);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ visibility: "restricted", shares: [B] });
  });

  test("a member who can't view it gets the not-found answer on every surface", async () => {
    const page = await at("GET", "/", C, { site: SITE, headers: { accept: "text/html" } });
    expect(page.status).toBe(404);
    const ghostPage = await at("GET", "/", C, { site: GHOST, headers: { accept: "text/html" } });
    expect(await page.text()).toBe((await ghostPage.text()).replaceAll(GHOST, SITE));

    expect(await err(await at("GET", `/u/${SITE}/x.txt`, C))).toEqual({ status: 404, error: { code: "not_found", message: "no such upload" } });
    expect(await err(await at("GET", `/u/${SITE}/__screenshot.png`, C))).toEqual({ status: 404, error: { code: "not_found", message: "no such upload" } });

    // db reads answer what a site that doesn't exist answers
    const same = async (path: (s: string) => string, site?: (s: string) => string) => {
      const mine = await at("GET", path(SITE), C, site ? { site: site(SITE) } : {});
      const ghost = await at("GET", path(GHOST), C, site ? { site: site(GHOST) } : {});
      expect(mine.status).toBe(ghost.status);
      expect(await mine.text()).toBe(await ghost.text());
      return mine.status;
    };
    expect(await same((s) => `/api/v1/db?site=${s}`)).toBe(200);
    expect(await same((s) => `/api/v1/db/notes?site=${s}`)).toBe(200);
    expect(await same(() => `/api/v1/db/notes/${docId}?site=${SITE}`)).toBe(404);
    expect(await same(() => "/api/v1/db/notes", (s) => s)).toBe(200);
    expect(await same(() => `/api/v1/db/notes/${docId}`, (s) => s)).toBe(404);
    expect(await same(() => "/api/v1/docs", (s) => s)).toBe(200);
    expect(await same(() => "/api/v1/uploads", (s) => s)).toBe(200);
    expect(await same(() => "/api/v1/connect", (s) => s)).toBe(200);
    expect(await same(() => "/api/v1/connect/linear/tools", (s) => s)).toBe(404);

    const hidden = { status: 404, error: { code: "not_found", message: `no site named "${SITE}"` } };
    expect(await err(await at("POST", "/api/v1/db/notes", C, { site: SITE, body: { text: "hi" } }))).toEqual(hidden);
    expect(await err(await at("PATCH", `/api/v1/db/notes/${docId}`, C, { site: SITE, body: { text: "hi" } }))).toEqual(hidden);
    expect(await err(await at("DELETE", `/api/v1/db/notes/${docId}`, C, { site: SITE }))).toEqual(hidden);
    expect(await err(await at("GET", "/api/v1/docs/plan", C, { site: SITE }))).toEqual(hidden);
    expect(await err(await at("POST", "/api/v1/notify/slack", C, { site: SITE, body: { target: "#x", text: "hi" } }))).toEqual(hidden);
    expect(await err(await at("POST", "/api/v1/ai/image", C, { site: SITE, body: { prompt: "x" } }))).toEqual(hidden);
    expect(await err(await at("GET", `/api/v1/sites/${SITE}`, C))).toEqual(hidden);
    expect(await err(await at("GET", `/api/v1/sites/${SITE}/deploys`, C))).toEqual(hidden);
    expect(await err(await at("DELETE", `/api/v1/sites/${SITE}`, C))).toEqual(hidden);
    expect(await err(await admin("GET", `${SITE}/access`, tokenC))).toEqual(hidden);
    expect(await (await at("GET", "/api/v1/site", C, { site: SITE })).json()).toMatchObject({ name: SITE, status: "live" });

    const getSite = await mcp(C, "get_site", { name: SITE });
    expect(getSite.isError).toBe(true);
    expect(getSite.content[0]!.text).toBe(`not_found: no site named "${SITE}"`);
    const query = await mcp(C, "db_query", { site: SITE, collection: "notes" });
    expect(query.content[0]!.text).toBe((await mcp(C, "db_query", { site: GHOST, collection: "notes" })).content[0]!.text);
    expect(query.content[0]!.text).not.toContain("launch codes");

    const squat = new FormData();
    squat.set("site", SITE);
    squat.set("bundle", await bundle({ "index.html": "<h1>mine</h1>" }), "bundle.tgz");
    expect(await err(await at("POST", "/api/v1/deploy", C, { form: squat }))).toEqual({ status: 403, error: { code: "forbidden", message: `"${SITE}" is taken` } });
  });

  test("a member who can't view it can't open a socket on it or subscribe to its data", async () => {
    expect(await sock(C, SITE)).toBeNull();
    const s = (await sock(C))!;
    s.send({ op: "sub", id: "n1", kind: "db", site: SITE, collection: "notes" });
    const refused = await s.next((f) => f.id === "n1");
    expect(refused).toMatchObject({ op: "error", error: { code: "not_found", message: `no site named "${SITE}"` } });
  });

  test("a site name is matched exactly, so another spelling of it is no site", async () => {
    const upper = SITE.toUpperCase();
    for (const who of [C, A]) {
      expect(await err(await at("GET", `/u/${upper}/x.txt`, who))).toEqual({ status: 404, error: { code: "not_found", message: "no such upload" } });
      const ghost = await (await at("GET", `/api/v1/db/notes?site=${GHOST}`, who)).text();
      expect(await (await at("GET", `/api/v1/db/notes?site=${upper}`, who)).text()).toBe(ghost);
    }
  });

  test("nothing can be planted under a name before its owner deploys it", async () => {
    const owner = `hush-${RUN}@x.test`;
    const name = `croma-${RUN}-plant`;
    const hidden = { status: 404, error: { code: "not_found", message: `no site named "${name}"` } };
    expect(await err(await at("POST", "/api/v1/db/notes", C, { site: name, body: { text: "planted" } }))).toEqual(hidden);
    const up = new FormData();
    up.set("file", new Blob(["planted"]), "planted.txt");
    expect(await err(await at("POST", "/api/v1/uploads", C, { site: name, form: up }))).toEqual(hidden);
    expect(await sock(C, name)).toBeNull();

    await deploy(name, owner);
    expect((await (await at("GET", "/api/v1/db/notes", owner, { site: name })).json()).items).toEqual([]);
    expect((await (await at("GET", "/api/v1/db", owner, { site: name })).json()).items).toEqual([]);
    expect((await (await at("GET", "/api/v1/uploads", owner, { site: name })).json()).items).toEqual([]);
  });

  test("a creator whose every site is hidden from the viewer answers like an unknown handle", async () => {
    const handle = `hush-${RUN}`;
    const res = await at("GET", `/api/v1/creators/${handle}`, C);
    const unknown = await at("GET", `/api/v1/creators/${handle}-none`, C);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe((await unknown.text()).replaceAll(`${handle}-none`, handle));
    const own = await at("GET", `/api/v1/creators/${handle}`, `${handle}@x.test`);
    expect((await own.json()).sites.map((s: { name: string }) => s.name)).toEqual([`croma-${RUN}-plant`]);
  });

  test("another owner's token gets the missing-site answer from the assets API", async () => {
    const assets = (site: string) => fetch(`${BASE}/api/v1/assets/${site}`, { headers: { authorization: `Bearer ${tokenC}` } });
    const res = await assets(SITE);
    const ghost = await assets(GHOST);
    expect(res.status).toBe(404);
    expect(ghost.status).toBe(404);
    expect(await res.text()).toBe((await ghost.text()).replaceAll(GHOST, SITE));
  });

  test("the beacon doesn't count a visit from someone who can't view the site", async () => {
    const before = await visits();
    expect((await at("POST", "/api/v1/beacon/visit", C, { site: SITE })).status).toBe(204);
    expect(await visits()).toBe(before);
    expect((await at("POST", "/api/v1/beacon/visit", B, { site: SITE })).status).toBe(204);
    expect(await visits()).toBe(before + 1);
  });

  test("it is in no listing a non-viewer can read", async () => {
    const texts = await Promise.all([
      at("GET", `/api/v1/sites?q=${SITE}`, C), at("GET", "/api/v1/sites?limit=100", C), at("GET", "/api/v1/universe", C),
      at("GET", "/api/v1/deploys?limit=100", C), at("GET", "/api/v1/creators/a", C),
      at("GET", `/api/v1/db/sites?site=home&filter=${encodeURIComponent(JSON.stringify({ name: SITE }))}`, C),
      at("GET", `/api/v1/db/sites/site_${SITE}?site=home`, C),
    ].map(async (r) => (await r).text()));
    texts.push((await mcp(C, "list_sites", { q: SITE })).content[0]!.text);
    texts.push((await mcp(C, "db_query", { collection: "sites", filter: { name: SITE } })).content[0]!.text);
    for (const t of texts) expect(t).not.toContain(SITE);
    expect(JSON.stringify(feed.frames)).not.toContain(SITE);
  });

  test("platform presence shows the world only to those who can view it", async () => {
    const inSite = (await sock(A, SITE))!;
    expect(inSite).not.toBeNull();
    const watch = async (email: string) => {
      const s = (await sock(email))!;
      s.send({ op: "sub", id: "pf", kind: "platform" });
      return (await s.next((f) => f.op === "platform")).members as { site: string; handle: string }[];
    };
    expect((await watch(C)).some((m) => m.site === SITE)).toBe(false);
    expect((await watch(B)).some((m) => m.site === SITE && m.handle === "a")).toBe(true);
    expect((await watch(A)).some((m) => m.site === SITE)).toBe(true);
    inSite.ws.close();
  });

  test("the owner and a shared email see all of it", async () => {
    for (const who of [A, B]) {
      expect(await (await at("GET", "/", who, { site: SITE })).text()).toContain(`secret ${SITE}`);
      expect((await at("GET", `/u/${SITE}/x.txt`, who)).status).toBe(200);
      expect((await (await at("GET", `/api/v1/db/notes?site=${SITE}`, who)).json()).items[0].data.text).toBe("launch codes");
      expect((await at("GET", `/api/v1/db/notes/${docId}`, who, { site: SITE })).status).toBe(200);
      expect((await (await at("GET", "/api/v1/docs", who, { site: SITE })).json()).items.map((d: any) => d.name)).toContain("plan");
      expect((await at("GET", "/api/v1/docs/plan", who, { site: SITE })).status).toBe(200);
      expect((await (await at("GET", "/api/v1/connect", who, { site: SITE })).json()).items.map((c: any) => c.name)).toEqual(["linear"]);
      expect((await at("GET", `/api/v1/sites/${SITE}`, who)).status).toBe(200);
      expect((await at("GET", `/api/v1/sites/${SITE}/deploys`, who)).status).toBe(200);
      expect(await (await at("GET", `/api/v1/sites?q=${SITE}`, who)).text()).toContain(SITE);
      expect(await (await at("GET", "/api/v1/deploys?limit=100", who)).text()).toContain(SITE);
      expect((await mcp(who, "get_site", { name: SITE })).isError).toBeFalsy();
      expect((await mcp(who, "list_sites", { q: SITE })).content[0]!.text).toContain(SITE);
      expect(await sock(who, SITE)).not.toBeNull();
    }
    expect((await mcp(A, "my_sites", {})).content[0]!.text).toContain(SITE);
    expect((await mcp(B, "my_sites", {})).content[0]!.text).not.toContain(SITE);
  });

  test("only the owner changes access, only with a token, and reserved names never change", async () => {
    expect((await admin("GET", `${SITE}/access`, tokenB)).status).toBe(403);
    const cookie = await at("GET", `/api/v1/admin/sites/${SITE}/access`, A);
    expect(cookie.status).toBe(403);
    expect((await cookie.json()).error.message).toBe("admin actions need an owner token");
    expect((await at("PUT", `/api/v1/admin/sites/${SITE}/visibility`, A, { body: { visibility: "members" } })).status).toBe(403);

    const pub = await admin("PUT", `${SITE}/visibility`, tokenA, { visibility: "public" });
    expect(pub.status).toBe(403);
    expect((await pub.json()).error.message).toContain("WORLDS_OPEN_SITES");
    expect((await admin("PUT", `${SITE}/visibility`, tokenA, { visibility: "secret" })).status).toBe(400);
    expect((await admin("POST", `${SITE}/shares`, tokenA, { email: "not-an-email" })).status).toBe(400);
    for (const name of ["home", "hello", "docs"]) {
      const res = await admin("PUT", `${name}/visibility`, tokenA, { visibility: "restricted" });
      expect(res.status).toBe(409);
      expect((await res.json()).error.code).toBe("reserved_name");
    }
    expect(await (await admin("GET", `${SITE}/access`, tokenA)).json()).toEqual({ visibility: "restricted", shares: [B] });
  });

  test("removing a share closes that person's socket on the site and drops their subscriptions to it", async () => {
    const onSite = (await sock(B, SITE))!;
    const home = (await sock(B))!;
    home.send({ op: "sub", id: "n2", kind: "db", site: SITE, collection: "notes" });
    await home.next((f) => f.op === "ack" && f.id === "n2");

    const removed = await admin("DELETE", `${SITE}/shares/${encodeURIComponent(B)}`, tokenA);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ visibility: "restricted", shares: [] });

    expect(await onSite.closed).toBe(4403);
    expect(onSite.frames.some((f) => f.op === "error" && f.error.code === "not_found")).toBe(true);
    expect(await home.next((f) => f.op === "error" && f.id === "n2")).toMatchObject({ error: { code: "not_found" } });
    await at("POST", "/api/v1/db/notes", A, { site: SITE, body: { text: "after" } });
    await Bun.sleep(200);
    expect(home.frames.some((f) => f.op === "event" && f.id === "n2")).toBe(false);

    expect((await at("GET", "/", B, { site: SITE })).status).toBe(404);
    expect((await at("GET", `/api/v1/sites/${SITE}`, B)).status).toBe(404);
    expect(await sock(B, SITE)).toBeNull();
  });

  // The share is deleted in the database directly, so the sweep never runs and only the
  // per-frame check can catch the socket once the access cache expires.
  test("a socket that outlived its access is refused on its next frame", async () => {
    const live = `croma-${RUN}-live`;
    await deploy(live, A);
    expect((await admin("POST", `${live}/shares`, tokenA, { email: B })).status).toBe(200);
    const s = (await sock(B, live))!;
    s.send({ op: "sub", id: "c1", kind: "channel", channel: "room" });
    await s.next((f) => f.op === "ack" && f.id === "c1");

    await rawSql("DELETE FROM site_shares WHERE site = $1 AND email = $2", [live, B]);
    await Bun.sleep(5_500);
    s.send({ op: "sub", id: "c2", kind: "channel", channel: "room" });
    expect(await s.next((f) => f.id === "c2")).toMatchObject({ op: "error", error: { code: "not_found", message: `no site named "${live}"` } });
    expect(await s.closed).toBe(4403);
  }, 15_000);

  test("members opens it to everyone signed in and back to restricted hides it again", async () => {
    const opened = await admin("PUT", `${SITE}/visibility`, tokenA, { visibility: "members" });
    expect(await opened.json()).toEqual({ visibility: "members", shares: [] });
    expect((await at("GET", "/", C, { site: SITE })).status).toBe(200);
    expect((await at("GET", `/api/v1/db/sites/site_${SITE}?site=home`, C)).status).toBe(200);
    expect((await (await at("GET", `/api/v1/db/notes?site=${SITE}`, C)).json()).items.length).toBe(2);
    expect(await (await at("GET", "/api/v1/universe", C)).text()).toContain(SITE);
    await feed.next((f) => f.op === "event" && f.type === "create" && f.doc?.name === SITE);
    const onSite = (await sock(C, SITE))!;
    expect(onSite).not.toBeNull();

    expect((await admin("PUT", `${SITE}/visibility`, tokenA, { visibility: "restricted" })).status).toBe(200);
    expect(await onSite.closed).toBe(4403);
    expect((await at("GET", "/", C, { site: SITE })).status).toBe(404);
    expect((await at("GET", `/api/v1/db/sites/site_${SITE}?site=home`, C)).status).toBe(404);
    expect(await (await at("GET", "/api/v1/universe", C)).text()).not.toContain(SITE);
    expect(await (await at("GET", `/api/v1/db/sites?site=home&filter=${encodeURIComponent(JSON.stringify({ name: SITE }))}`, C)).text()).not.toContain(SITE);
    await feed.next((f) => f.op === "event" && f.type === "delete");
  });

  test("deleting the site takes its shares with it", async () => {
    expect((await admin("POST", `${SITE}/shares`, tokenA, { email: B })).status).toBe(200);
    expect((await at("DELETE", `/api/v1/sites/${SITE}`, A)).status).toBe(200);
    const form = new FormData();
    form.set("site", SITE);
    form.set("bundle", await bundle({ "index.html": "<h1>again</h1>" }), "bundle.tgz");
    expect((await at("POST", "/api/v1/deploy", A, { form })).status).toBe(200);
    expect(await (await admin("GET", `${SITE}/access`, tokenA)).json()).toEqual({ visibility: "restricted", shares: [] });
    expect((await at("GET", "/", B, { site: SITE })).status).toBe(404);
  });
});

describe("restricted sites (google, path routing)", () => {
  const PORT = 11600 + Math.floor(Math.random() * 400);
  const BASE = `http://localhost:${PORT}`;
  const SECRET = "restricted-secret";
  const X = `snapx-${RUN}`;
  const YS = `snapy-${RUN}`;
  const OWNER = "o@x.test";
  let proc: ReturnType<typeof Bun.spawn>;
  let dir: string;
  let snap: string;

  const exp = () => Date.now() + 3_600_000;
  const session = (email: string) => `world_session=${sealAs(SECRET, "session", { email, name: "T", picture: "", exp: exp() })}`;
  const at = (method: string, path: string, cookie: string, headers: Record<string, string> = {}, body?: unknown) =>
    fetch(`${BASE}${path}`, {
      method,
      redirect: "manual",
      headers: { cookie, "x-worlds-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-restricted-g-"));
    proc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: ROOT,
      env: { ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_ROUTING: "path",
             WORLDS_SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret",
             WORLDS_PUBLIC_ORIGIN: BASE, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0", WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "" },
      stdout: "ignore",
      stderr: "ignore",
    });
    await waitUp(BASE);
    for (const site of [X, YS]) {
      const form = new FormData();
      form.set("site", site);
      form.set("bundle", await bundle({ "index.html": `<h1>page ${site}</h1>` }), "bundle.tgz");
      const res = await fetch(`${BASE}/api/v1/deploy`, { method: "POST", headers: { cookie: session(OWNER), "x-worlds-csrf": "1" }, body: form });
      if (res.status !== 200) throw new Error(`deploy failed: ${res.status} ${await res.text()}`);
      expect((await at("POST", "/api/v1/db/notes", session(OWNER), { "x-worlds-site": site }, { text: `in ${site}` })).status).toBe(200);
    }
    const hop = await fetch(`${BASE}/app/${X}/?__render=${sealAs(SECRET, "render", { render: true, site: X, exp: exp() })}`, { redirect: "manual" });
    expect(hop.status).toBe(302);
    snap = hop.headers.get("set-cookie")!.split(";")[0]!;
  });

  afterAll(async () => {
    proc?.kill();
    await rm(dir, { recursive: true, force: true });
  });

  test("a screenshot session sees its own site and nothing else", async () => {
    expect(await (await at("GET", `/app/${X}/`, snap)).text()).toContain(`page ${X}`);
    expect((await at("GET", `/app/${YS}/`, snap)).status).toBe(404);
    expect((await at("GET", `/api/v1/sites/${X}`, snap)).status).toBe(200);
    expect((await at("GET", `/api/v1/sites/${YS}`, snap)).status).toBe(404);
    expect((await (await at("GET", "/api/v1/db/notes", snap, { "x-worlds-site": X })).json()).items[0].data.text).toBe(`in ${X}`);
    expect((await (await at("GET", "/api/v1/db/notes", snap, { "x-worlds-site": YS })).json()).items).toEqual([]);
    expect((await (await at("GET", `/api/v1/db/notes?site=${YS}`, snap, { "x-worlds-site": X })).json()).items).toEqual([]);
    const listed = (await (await at("GET", "/api/v1/sites?limit=100", snap)).json()).items.map((s: { name: string }) => s.name);
    expect(listed).toEqual([X]);
    expect(await (await at("GET", "/api/v1/deploys?limit=100", snap)).text()).not.toContain(YS);
  });

  test("a render token without a site yields no session", async () => {
    const hop = await fetch(`${BASE}/app/${X}/?__render=${sealAs(SECRET, "render", { render: true, exp: exp() })}`, { redirect: "manual" });
    expect(hop.headers.get("set-cookie")).toBeNull();
    expect((await at("GET", `/app/${X}/`, "", { accept: "text/html" })).status).toBe(302);
  });

  test("path routing: a member who can't view it gets nothing by path, header or socket", async () => {
    const c = session(C);
    expect((await at("GET", `/app/${X}/`, c)).status).toBe(404);
    expect((await (await at("GET", "/api/v1/db/notes", c, { "x-worlds-site": X })).json()).items).toEqual([]);
    expect((await at("POST", "/api/v1/db/notes", c, { "x-worlds-site": X }, { text: "hi" })).status).toBe(404);
    expect(await socket(`ws://localhost:${PORT}/api/v1/socket?site=${X}`, { cookie: c })).toBeNull();
    const own = await socket(`ws://localhost:${PORT}/api/v1/socket?site=${X}`, { cookie: session(OWNER) });
    expect(own).not.toBeNull();
    own!.ws.close();
  });
});

describe("the platform registry", () => {
  const HIDDEN = `reg-${RUN}-hidden`;
  const OPEN = `reg-${RUN}-open`;
  const who = { email: "reg@x.test", handle: "reg", name: "Reg", avatar: "" };
  let dir: string;
  let db: typeof import("../server/db");
  let sites: typeof import("../server/sites");

  // As in docs.test.ts: when another file already imported the server modules, these
  // rows land in that database, so the names are unique and removed afterwards.
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-registry-"));
    const keys = ["WORLDS_DB", "DATABASE_URL", "WORLDS_DATA_DIR"] as const;
    const saved = keys.map((k) => process.env[k]);
    Object.assign(process.env, { WORLDS_DB: "sqlite", DATABASE_URL: "registry-test.sqlite", WORLDS_DATA_DIR: dir });
    db = await import("../server/db");
    sites = await import("../server/sites");
    keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
    if (!db.dbReady()) await db.initDb();
  });

  afterAll(async () => {
    await sites.unpublishSiteDoc(OPEN).catch(() => {});
    await db.sql`DELETE FROM sites WHERE name IN (${HIDDEN}, ${OPEN})`.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  test("publishing a restricted site writes nothing and emits nothing", async () => {
    const emitted: string[] = [];
    const off = db.onChange((ev) => {
      const name = (ev.doc as { name?: string } | null)?.name;
      if (name === HIDDEN || name === OPEN) emitted.push(name);
    });
    await sites.upsertSite(HIDDEN, who, {}, "restricted");
    await sites.upsertSite(OPEN, who, {}, "members");
    await sites.publishSiteDoc(HIDDEN, true);
    await sites.publishSiteDoc(OPEN, true);
    off();
    const rows = await db.sql`SELECT id FROM documents WHERE site = 'home' AND collection = 'sites' AND id IN (${`site_${HIDDEN}`}, ${`site_${OPEN}`})`;
    expect(rows.map((r: { id: string }) => r.id)).toEqual([`site_${OPEN}`]);
    expect(emitted).toEqual([OPEN]);
  });
});
