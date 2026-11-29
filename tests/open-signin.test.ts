import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Optional sign-in on the open origin: a Cloudflare Access JWT on /auth/login becomes the
// open origin's own session, which opens `read: "signed-in"` collections of public sites
// and nothing else.

const RUN = Date.now().toString(36);
const ROOT = new URL("..", import.meta.url).pathname;
const OPEN = "static.test";
const OPEN_ORIGIN = `https://${OPEN}`;
const PRIVATE = "worlds.test";
const OWNER = "o@x.test";
const FRIEND = `Fr${RUN}@Friends.test`;
const SECRET_KEY = "open-signin-secret";
const TEAM = "team.test";
const AUD = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9";
const PUB = `spub-${RUN}`;
const MEM = `smem-${RUN}`;
const RES = `sres-${RUN}`;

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

// A token sealed the way `label` derives its key: "worlds/v2/<typ>" is the private origin's.
function sealWith(label: string, obj: object): string {
  const key = createHmac("sha256", SECRET_KEY).update(label).digest();
  const payload = Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("hex")}`;
}
const sealAs = (typ: string, obj: object) => sealWith(`worlds/v2/${typ}`, { ...obj, typ });

interface Answer { status: number; headers: Record<string, string>; body: string }

async function answer(res: Response): Promise<Answer> {
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (k !== "date") headers[k] = v; });
  return { status: res.status, headers, body: await res.text() };
}

const b64 = (v: object | Uint8Array | ArrayBuffer) =>
  Buffer.from(v instanceof Uint8Array || v instanceof ArrayBuffer ? new Uint8Array(v as ArrayBuffer) : JSON.stringify(v)).toString("base64url");

const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };

describe("open origin sign-in", () => {
  const PORT = 14100 + Math.floor(Math.random() * 400);
  const BASE = `http://127.0.0.1:${PORT}`;
  let proc: ReturnType<typeof Bun.spawn>;
  let certs: ReturnType<typeof Bun.serve>;
  let certHits = 0;
  let dir: string;
  let env: Record<string, string>;
  let token: string;
  let notFound: Answer;
  let signing: CryptoKeyPair;
  let impostor: CryptoKeyPair;

  const now = () => Math.floor(Date.now() / 1000);
  const claims = (over: Record<string, unknown> = {}) => ({
    aud: [AUD], iss: `https://${TEAM}`, email: FRIEND, sub: "u1", type: "app", iat: now(), nbf: now(), exp: now() + 600, ...over,
  });
  const jwt = async (body: object, opts: { key?: CryptoKey; kid?: string; alg?: string } = {}) => {
    const h = b64({ alg: opts.alg ?? "RS256", kid: opts.kid ?? "k1", typ: "JWT" });
    const p = b64(body);
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", opts.key ?? signing.privateKey, new TextEncoder().encode(`${h}.${p}`));
    return `${h}.${p}.${b64(sig)}`;
  };

  const at = (host: string, method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    fetch(`${BASE}${path}`, { method, redirect: "manual", headers: { host, ...headers }, body });
  const ownerCookie = () => `__Host-world_session=${sealAs("session", { email: OWNER, name: "O", picture: "", exp: Date.now() + 3_600_000 })}`;
  const priv = (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    at(PRIVATE, method, path, { cookie: ownerCookie(), "x-worlds-csrf": "1", ...headers }, body);
  const open = (path: string, cookie = "", site = PUB, headers: Record<string, string> = {}) =>
    at(OPEN, "GET", path, { "x-worlds-site": site, ...(cookie ? { cookie } : {}), ...headers });
  const login = (assertion?: string, rd = `/sites/${PUB}/play/`, headers: Record<string, string> = {}) =>
    at(OPEN, "GET", `/auth/login?rd=${encodeURIComponent(rd)}`, { ...(assertion ? { "cf-access-jwt-assertion": assertion } : {}), ...headers });
  const sessionCookie = async () => {
    const res = await login(await jwt(claims()));
    return res.headers.get("set-cookie")!.split(";")[0]!;
  };
  const admin = (site: string, visibility: string) =>
    at(PRIVATE, "PUT", `/api/v1/admin/sites/${site}/visibility`, { authorization: `Bearer ${token}`, "content-type": "application/json" }, JSON.stringify({ visibility }));
  const deploy = async (site: string, collections: Record<string, object>) => {
    const form = new FormData();
    form.set("site", site);
    form.set("allow_widen", "1");
    form.set("bundle", await bundle({ "index.html": `<h1>${site}</h1>`, ".world.json": JSON.stringify({ collections }) }), "bundle.tgz");
    const res = await priv("POST", "/api/v1/deploy", { authorization: `Bearer ${token}`, cookie: "" }, form);
    if (res.status !== 200) throw new Error(`deploy failed: ${res.status} ${await res.text()}`);
  };
  const write = async (site: string, collection: string, data: object) => {
    const res = await priv("POST", `/api/v1/db/${collection}`, { "x-worlds-site": site, "content-type": "application/json" }, JSON.stringify(data));
    expect(res.status).toBe(200);
    return (await res.json()) as { id: string };
  };

  interface Client { ws: WebSocket; frames: Record<string, any>[]; send(f: object): void }
  const connect = (site: string, headers: Record<string, string> = {}): Promise<Client> => new Promise((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/v1/socket?site=${site}`, { headers: { host: OPEN, origin: OPEN_ORIGIN, ...headers } } as never);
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
    signing = (await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])) as CryptoKeyPair;
    impostor = (await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])) as CryptoKeyPair;
    const pub = await crypto.subtle.exportKey("jwk", signing.publicKey);
    certs = Bun.serve({
      port: 0,
      fetch() {
        certHits++;
        return Response.json({ keys: [{ kty: "RSA", n: pub.n, e: pub.e, kid: "k1", alg: "RS256", use: "sig" }] });
      },
    });

    dir = await mkdtemp(join(tmpdir(), "worlds-open-signin-"));
    env = {
      ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_ROUTING: "path",
      WORLDS_SESSION_SECRET: SECRET_KEY, GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret",
      WORLDS_BASE_DOMAIN: PRIVATE, WORLDS_PUBLIC_ORIGIN: `https://${PRIVATE}`, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0",
      WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", WORLDS_OPEN_HOST: OPEN, WORLDS_OPEN_ORIGIN: OPEN_ORIGIN,
      WORLDS_OPEN_SITES: `${PUB},${MEM},${RES}`, WORLDS_OPEN_ACCESS_TEAM: TEAM, WORLDS_OPEN_ACCESS_AUD: AUD,
      WORLDS_OPEN_ACCESS_CERTS_URL: `http://127.0.0.1:${certs.port}/cdn-cgi/access/certs`,
    } as Record<string, string>;
    proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
    await waitUp(BASE);
    token = mintOwner(env, OWNER);
    notFound = await answer(await at(OPEN, "GET", "/definitely-not-here"));

    const rules = { club: { read: "signed-in" }, pubcol: { read: "public" }, mine: { read: "owner" } };
    await deploy(PUB, rules);
    expect((await admin(PUB, "public")).status).toBe(200);
    await write(PUB, "club", { note: "members of the club" });
    await write(PUB, "pubcol", { n: 1 });
    await write(PUB, "mine", { owner: "only" });
    for (const site of [MEM, RES]) {
      await deploy(site, { club: { read: "signed-in" } });
      await write(site, "club", { note: `hidden in ${site}` });
    }
    expect((await admin(MEM, "members")).status).toBe(200);
  });

  afterAll(async () => {
    proc?.kill();
    certs?.stop(true);
    await rm(dir, { recursive: true, force: true });
  });

  test("a valid Access JWT sets a host-only session and returns to the page", async () => {
    const res = await login(await jwt(claims()));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/sites/${PUB}/play/`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toStartWith("__Host-wp_session=");
    const attrs = cookie.split(";").slice(1).map((a) => a.trim());
    expect(attrs.sort()).toEqual(["HttpOnly", "Max-Age=2592000", "Path=/", "SameSite=Lax", "Secure"]);

    const single = await login(await jwt(claims({ aud: AUD })));
    expect(single.status).toBe(302);
  });

  test("the session shows in me() and opens the site's signed-in collections", async () => {
    const cookie = await sessionCookie();
    expect(await (await open("/api/v1/me", cookie)).json()).toEqual({ email: FRIEND.toLowerCase(), handle: `fr${RUN}` });
    expect(await (await open("/api/v1/me")).json()).toBeNull();

    const list = await (await open("/api/v1/db/club", cookie)).json();
    expect(list.items.map((d: { data: object }) => d.data)).toEqual([{ note: "members of the club" }]);
    expect(list.items[0].created_by).toBeUndefined();
    const doc = await (await open(`/api/v1/db/club/${list.items[0].id}`, cookie)).json();
    expect(doc.created_by).toBeUndefined();
    expect((await (await open("/api/v1/db", cookie)).json()).items.map((c: { name: string }) => c.name)).toEqual(["club", "pubcol"]);
    expect((await (await open("/api/v1/db")).json()).items.map((c: { name: string }) => c.name)).toEqual(["pubcol"]);

    expect(await answer(await open("/api/v1/db/club"))).toEqual(notFound);
    expect(await answer(await open(`/api/v1/db/club/${list.items[0].id}`))).toEqual(notFound);
    expect(await answer(await open("/api/v1/db/mine", cookie))).toEqual(notFound);
    expect(await answer(await open("/api/v1/db/club", cookie, PUB, { origin: "https://evil.test" }))).toEqual(notFound);
    expect(await (await open("/api/v1/me", cookie, PUB, { origin: "https://evil.test" })).json()).toBeNull();
  });

  test("the socket streams a signed-in collection only to a signed-in visitor", async () => {
    const cookie = await sessionCookie();
    const signedIn = await connect(PUB, { cookie });
    const visitor = await connect(PUB);
    const foreign = await connect(PUB, { cookie, origin: "https://evil.test" });
    signedIn.send({ op: "sub", id: "c", kind: "db", collection: "club" });
    visitor.send({ op: "sub", id: "c", kind: "db", collection: "club" });
    foreign.send({ op: "sub", id: "c", kind: "db", collection: "club" });
    visitor.send({ op: "sub", id: "p", kind: "db", collection: "pubcol" });
    await frame(signedIn, (f) => f.op === "ack" && f.id === "c");
    await frame(visitor, (f) => f.op === "ack" && f.id === "p");
    const refusal = { op: "error", id: "c", error: { code: "not_found", message: "not found" } };
    expect(await frame(visitor, (f) => f.id === "c")).toEqual(refusal);
    expect(await frame(foreign, (f) => f.id === "c")).toEqual(refusal);
    signedIn.send({ op: "sub", id: "m", kind: "db", collection: "mine" });
    expect(await frame(signedIn, (f) => f.id === "m")).toEqual({ ...refusal, id: "m" });

    const created = await write(PUB, "club", { note: "fresh" });
    const ev = await frame(signedIn, (f) => f.op === "event" && f.id === "c");
    expect(ev.doc.id).toBe(created.id);
    expect(ev.doc.created_by).toBeUndefined();
    await write(PUB, "pubcol", { n: 2 });
    await frame(visitor, (f) => f.op === "event" && f.id === "p");
    expect(JSON.stringify(visitor.frames) + JSON.stringify(foreign.frames)).not.toContain("fresh");
    for (const c of [signedIn, visitor, foreign]) c.ws.close();
  });

  test("every bad credential gets the 401 page and no cookie", async () => {
    const hs = (() => {
      const h = b64({ alg: "HS256", kid: "k1", typ: "JWT" });
      const p = b64(claims());
      return `${h}.${p}.${createHmac("sha256", AUD).update(`${h}.${p}`).digest("base64url")}`;
    })();
    const probes: [string, string | undefined, Record<string, string>?][] = [
      ["wrong aud", await jwt(claims({ aud: ["0123456789abcdef0123456789abcdef"] }))],
      ["wrong iss", await jwt(claims({ iss: "https://other.test" }))],
      ["expired", await jwt(claims({ exp: now() - 5 }))],
      ["nbf in the future", await jwt(claims({ nbf: now() + 600 }))],
      ["iat in the future", await jwt(claims({ iat: now() + 600 }))],
      ["alg none", `${b64({ alg: "none", kid: "k1" })}.${b64(claims())}.`],
      ["alg none, signed", `${b64({ alg: "none", kid: "k1" })}.${(await jwt(claims())).split(".").slice(1).join(".")}`],
      ["HS256 keyed by the AUD", hs],
      ["another key, same kid", await jwt(claims(), { key: impostor.privateKey })],
      ["unknown kid", await jwt(claims(), { kid: "k9" })],
      ["no email", await jwt(claims({ email: undefined }))],
      ["garbage", "not.a.jwt"],
      ["forged email header", undefined, { "cf-access-authenticated-user-email": FRIEND }],
      ["forged gateway header", undefined, { "x-auth-request-email": FRIEND }],
      ["Access cookie only", undefined, { cookie: `CF_Authorization=${await jwt(claims())}` }],
    ];
    for (const [label, assertion, headers] of probes) {
      const got = await answer(await login(assertion, `/sites/${PUB}/`, headers ?? {}));
      expect({ label, status: got.status, cookie: got.headers["set-cookie"] }).toEqual({ label, status: 401, cookie: undefined });
      expect(got.body).toContain("Cloudflare Access");
      expect(got.headers["cache-control"]).toBe("no-store");
    }
    expect(certHits).toBe(1);
  });

  test("rd only ever returns to a public-site path on this origin", async () => {
    const assertion = await jwt(claims());
    for (const rd of ["https://evil.test/", "//evil.test", "/\\evil", "javascript:alert(1)", "/app/x", "/sites//evil.test", `/sites/${PUB}/\u0009x`, ""]) {
      const res = await login(assertion, rd);
      expect({ rd, location: res.headers.get("location") }).toEqual({ rd, location: "/" });
    }
    expect((await login(assertion, `/sites/${PUB}/play/?level=2#top`)).headers.get("location")).toBe(`/sites/${PUB}/play/?level=2#top`);
  });

  test("the open session and private sessions never stand in for each other", async () => {
    const cookie = await sessionCookie();
    const openToken = cookie.slice(cookie.indexOf("=") + 1);
    for (const c of [cookie, `__Host-world_session=${openToken}`, `world_session=${openToken}`]) {
      expect((await at(PRIVATE, "GET", "/api/v1/me", { cookie: c, "x-worlds-csrf": "1" })).status).toBe(401);
    }
    expect((await priv("GET", "/api/v1/me")).status).toBe(200);

    const privSession = ownerCookie().split("=").slice(1).join("=");
    const exp = Date.now() + 3_600_000;
    const forged = [
      ownerCookie(),
      `world_session=${privSession}`,
      `__Host-wp_session=${privSession}`,
      `wp_session=${privSession}`,
      `__Host-wp_session=${sealAs("open-session", { email: OWNER, iat: now(), exp: now() + 600 })}`,
      `__Host-wp_session=${sealAs("snapshot", { email: OWNER, name: "S", picture: "", site: PUB, exp })}`,
      `__Host-wp_session=${sealWith("worlds/open/v1/open-session", { email: OWNER, iat: now() - 7200, exp: now() - 60, typ: "open-session" })}`,
      `__Host-wp_session=${sealWith("worlds/open/v1/open-session", { email: OWNER, iat: now(), exp: now() + 600, typ: "session" })}`,
      `wp_session=${openToken}`,
    ];
    for (const c of forged) {
      expect({ c, me: await (await open("/api/v1/me", c)).json() }).toEqual({ c, me: null });
      expect({ c, ...(await answer(await open("/api/v1/db/club", c))) }).toEqual({ c, ...notFound });
    }
    const sealedByHand = `__Host-wp_session=${sealWith("worlds/open/v1/open-session", { email: OWNER, iat: now(), exp: now() + 600, typ: "open-session" })}`;
    expect((await (await open("/api/v1/me", sealedByHand)).json()).email).toBe(OWNER);
  });

  test("a session opens nothing on a members or restricted site", async () => {
    const cookie = await sessionCookie();
    for (const site of [MEM, RES]) {
      for (const path of [`/sites/${site}/`, `/sites/${site}/index.html`]) {
        expect({ path, ...(await answer(await at(OPEN, "GET", path, { cookie }))) }).toEqual({ path, ...notFound });
      }
      for (const path of ["/api/v1/site", "/api/v1/me", "/api/v1/db", "/api/v1/db/club"]) {
        expect({ site, path, ...(await answer(await open(path, cookie, site))) }).toEqual({ site, path, ...notFound });
      }
      expect({ site, ...(await answer(await open(`/api/v1/db/club?site=${site}`, cookie))) }).toEqual({ site, ...notFound });
      expect(await connect(site, { cookie }).then((c) => { c.ws.close(); return "open"; }, () => "refused")).toBe("refused");
    }
    for (const path of ["/", "/healthz", "/api/v1/sites", `/app/${PUB}/`, "/auth/callback", "/auth/google", "/mcp"]) {
      expect({ path, ...(await answer(await at(OPEN, "GET", path, { cookie }))) }).toEqual({ path, ...notFound });
    }
  });

  test("logout clears the cookie, and only for this origin", async () => {
    const cookie = await sessionCookie();
    const out = await at(OPEN, "POST", "/auth/logout", { cookie, origin: OPEN_ORIGIN, "sec-fetch-site": "same-origin" });
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toBe("__Host-wp_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax");
    expect((await at(OPEN, "POST", "/auth/logout", { cookie })).status).toBe(204);

    const foreign: Record<string, string>[] = [{ origin: "https://evil.test" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }];
    for (const probe of foreign) {
      expect({ probe, ...(await answer(await at(OPEN, "POST", "/auth/logout", { cookie, ...probe }))) }).toEqual({ probe, ...notFound });
    }
    for (const method of ["GET", "PUT", "DELETE"]) {
      expect({ method, ...(await answer(await at(OPEN, method, "/auth/logout", { cookie, origin: OPEN_ORIGIN }))) }).toEqual({ method, ...notFound });
    }
    expect({ ...(await answer(await at(OPEN, "POST", "/auth/login", { origin: OPEN_ORIGIN }))) }).toEqual(notFound);
    expect(await answer(await login(await jwt(claims()), `/sites/${PUB}/`, { origin: "https://evil.test" }))).toEqual(notFound);
  });
});

describe("open origin sign-in, not configured", () => {
  const PORT = 14600 + Math.floor(Math.random() * 400);
  const BASE = `http://127.0.0.1:${PORT}`;
  let proc: ReturnType<typeof Bun.spawn>;
  let dir: string;
  const base = {
    ...process.env, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_ROUTING: "path", WORLDS_SESSION_SECRET: SECRET_KEY,
    GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret", WORLDS_BASE_DOMAIN: PRIVATE,
    WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0", WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", WORLDS_OPEN_HOST: OPEN,
    WORLDS_OPEN_ORIGIN: `http://${OPEN}`, WORLDS_OPEN_SITES: "", WORLDS_OPEN_ACCESS_TEAM: "", WORLDS_OPEN_ACCESS_AUD: "",
  } as Record<string, string>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "worlds-open-signin-off-"));
    proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env: { ...base, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: dir }, stdout: "ignore", stderr: "ignore" });
    await waitUp(BASE);
  });

  afterAll(async () => {
    proc?.kill();
    await rm(dir, { recursive: true, force: true });
  });

  test("/auth/* on the open origin is the constant 404", async () => {
    const at = (method: string, path: string, headers: Record<string, string> = {}) =>
      fetch(`${BASE}${path}`, { method, redirect: "manual", headers: { host: OPEN, ...headers } }).then(answer);
    const notFound = await at("GET", "/definitely-not-here");
    const session = `wp_session=${sealWith("worlds/open/v1/open-session", { email: OWNER, iat: 0, exp: Date.now(), typ: "open-session" })}`;
    expect(await at("GET", "/auth/login?rd=/sites/x/", { "cf-access-jwt-assertion": "a.b.c" })).toEqual(notFound);
    expect(await at("POST", "/auth/logout", { cookie: session })).toEqual(notFound);
  });

  test("a half or malformed Access config refuses to boot", () => {
    const boot = (extra: Record<string, string>) => {
      const r = Bun.spawnSync(["bun", "server/index.ts"], { cwd: ROOT, env: { ...base, WORLDS_PORT: "1", WORLDS_DATA_DIR: dir, ...extra }, timeout: 15_000 });
      return { code: r.exitCode, err: r.stderr.toString() };
    };
    const cases: [Record<string, string>, string][] = [
      [{ WORLDS_OPEN_ACCESS_TEAM: TEAM }, "set together"],
      [{ WORLDS_OPEN_ACCESS_AUD: AUD }, "set together"],
      [{ WORLDS_OPEN_ACCESS_TEAM: `https://${TEAM}`, WORLDS_OPEN_ACCESS_AUD: AUD }, "bare hostname"],
      [{ WORLDS_OPEN_ACCESS_TEAM: `${TEAM}/x`, WORLDS_OPEN_ACCESS_AUD: AUD }, "bare hostname"],
      [{ WORLDS_OPEN_ACCESS_TEAM: TEAM, WORLDS_OPEN_ACCESS_AUD: "not-hex" }, "hex AUD"],
      [{ WORLDS_OPEN_ACCESS_TEAM: TEAM, WORLDS_OPEN_ACCESS_AUD: AUD, WORLDS_OPEN_ACCESS_CERTS_URL: "https://evil.test/certs" }, "loopback"],
      [{ WORLDS_OPEN_ACCESS_TEAM: TEAM, WORLDS_OPEN_ACCESS_AUD: AUD, WORLDS_AUTH: "gateway", WORLDS_SESSION_SECRET: "" }, "WORLDS_SESSION_SECRET"],
    ];
    for (const [extra, message] of cases) {
      const got = boot(extra);
      expect({ extra, failed: got.code !== 0, has: got.err.includes(message) }).toEqual({ extra, failed: true, has: true });
    }
  });
});
