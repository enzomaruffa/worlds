import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Anonymous visitors on the open origin can create documents, and only create them, in a
// public site's `write: "anonymous"` collections, from the site's own pages, under hard caps.

const RUN = Date.now().toString(36);
const ROOT = new URL("..", import.meta.url).pathname;
const OPEN = "static.test";
const OPEN_ORIGIN = `https://${OPEN}`;
const PRIVATE = "worlds.test";
const OWNER = "o@x.test";
const FRIEND = `fr${RUN}@friends.test`;
const SECRET_KEY = "open-anon-secret";
const TEAM = "team.test";
const AUD = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9";
const TURNSTILE_SECRET = "turnstile-test-secret";
const PER_IP = 5;
const PER_SITE = 25;

const GUESTBOOK = {
  read: "public", write: "anonymous", create_only: true, per_ip_per_hour: 3, max_docs: 50,
  fields: { name: { type: "string", maxLen: 40 }, msg: { type: "string", maxLen: 280 } },
};
const PUB_RULES = {
  guestbook: GUESTBOOK,
  wishes: { read: "signed-in", write: "signed-in" },
  loose: { read: "public", write: "anonymous" },
  rich: { read: "public", write: "anonymous", fields: { html: { type: "string", plainText: false } } },
  tiny: { read: "public", write: "anonymous", max_docs: 2 },
  shout: { read: "public", write: "anonymous", turnstile: true, fields: { msg: { type: "string" } } },
  signed: { read: "public", write: "anonymous", expose_author: true },
  jobs: { read: "public", write: "token" },
};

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

function sealAs(typ: string, obj: object): string {
  const key = createHmac("sha256", SECRET_KEY).update(`worlds/v2/${typ}`).digest();
  const payload = Buffer.from(JSON.stringify({ ...obj, typ })).toString("base64url");
  return `${payload}.${createHmac("sha256", key).update(payload).digest("hex")}`;
}

interface Answer { status: number; headers: Record<string, string>; body: string }

async function answer(res: Response): Promise<Answer> {
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (k !== "date") headers[k] = v; });
  return { status: res.status, headers, body: await res.text() };
}

const b64 = (v: object | ArrayBuffer) =>
  Buffer.from(v instanceof ArrayBuffer ? new Uint8Array(v) : JSON.stringify(v)).toString("base64url");

const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };

interface Doc { id: string; data: Record<string, unknown>; created_by?: string }

// One server on the open host, with a public site deployed under `rules`.
function world(opts: { env?: Record<string, string>; sites: Record<string, Record<string, object>> }) {
  const PORT = 15100 + Math.floor(Math.random() * 800);
  const BASE = `http://127.0.0.1:${PORT}`;
  const s = {
    proc: null as ReturnType<typeof Bun.spawn> | null,
    certs: null as ReturnType<typeof Bun.serve> | null,
    dir: "",
    owner: "",
    notFound: null as Answer | null,
    signing: null as CryptoKeyPair | null,
    port: PORT,
  };

  const at = (host: string, method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    fetch(`${BASE}${path}`, { method, redirect: "manual", headers: { host, ...headers }, body });
  const ownerCookie = () => `__Host-world_session=${sealAs("session", { email: OWNER, name: "O", picture: "", exp: Date.now() + 3_600_000 })}`;
  const priv = (method: string, path: string, site: string) =>
    at(PRIVATE, method, path, { cookie: ownerCookie(), "x-worlds-csrf": "1", "x-worlds-site": site });
  const privItems = async (site: string, collection: string) =>
    ((await (await priv("GET", `/api/v1/db/${collection}?limit=100`, site)).json()) as { items: Doc[] }).items;
  const ownerApi = (method: string, path: string, body?: object) =>
    at(PRIVATE, method, path, { authorization: `Bearer ${s.owner}`, "x-worlds-csrf": "1", "content-type": "application/json" }, body ? JSON.stringify(body) : undefined);
  const deploy = async (site: string, collections: Record<string, object>) => {
    const form = new FormData();
    form.set("site", site);
    form.set("allow_widen", "1");
    form.set("bundle", await bundle({ "index.html": `<h1>${site}</h1>`, ".world.json": JSON.stringify({ collections }) }), "bundle.tgz");
    const res = await at(PRIVATE, "POST", "/api/v1/deploy", { authorization: `Bearer ${s.owner}`, "x-worlds-csrf": "1" }, form);
    if (res.status !== 200) throw new Error(`deploy failed: ${res.status} ${await res.text()}`);
    expect((await ownerApi("PUT", `/api/v1/admin/sites/${site}/visibility`, { visibility: "public" })).status).toBe(200);
  };
  // What the site's own page sends from a visitor's browser. An empty value leaves the header out.
  const post = (site: string, collection: string, body: unknown, ip: string, headers: Record<string, string> = {}, method = "POST", path = "") => {
    const all: Record<string, string> = {
      origin: OPEN_ORIGIN, "sec-fetch-site": "same-origin", "x-worlds-site": site, "x-worlds-csrf": "1",
      "content-type": "application/json", "cf-connecting-ip": ip, ...headers,
    };
    const sent = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== ""));
    return at(OPEN, method, `/api/v1/db/${collection}${path}`, sent, body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  };
  const openGet = (site: string, path: string) => at(OPEN, "GET", path, { "x-worlds-site": site });
  const sessionCookie = async (email: string) => {
    const now = Math.floor(Date.now() / 1000);
    const h = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
    const p = b64({ aud: [AUD], iss: `https://${TEAM}`, email, sub: "u1", type: "app", iat: now, nbf: now, exp: now + 600 });
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", s.signing!.privateKey, new TextEncoder().encode(`${h}.${p}`));
    const res = await at(OPEN, "GET", "/auth/login?rd=/", { "cf-access-jwt-assertion": `${h}.${p}.${b64(sig)}` });
    expect(res.status).toBe(302);
    return res.headers.get("set-cookie")!.split(";")[0]!;
  };
  const rows = async (table: string, site: string): Promise<string> => {
    if (process.env.WORLDS_DB === "sqlite") {
      const db = new Database(join(s.dir, "worlds.sqlite"));
      const out = db.query(`SELECT * FROM ${table} WHERE site = ?`).all(site);
      db.close();
      return JSON.stringify(out);
    }
    const db = new SQL(process.env.DATABASE_URL ?? "postgres://world:world@localhost:5499/world");
    const out = await db.unsafe(`SELECT * FROM ${table} WHERE site = $1`, [site]);
    await db.close();
    return JSON.stringify(out);
  };

  beforeAll(async () => {
    s.signing = (await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])) as CryptoKeyPair;
    const pub = await crypto.subtle.exportKey("jwk", s.signing.publicKey);
    s.certs = Bun.serve({ port: 0, fetch: () => Response.json({ keys: [{ kty: "RSA", n: pub.n, e: pub.e, kid: "k1", alg: "RS256", use: "sig" }] }) });
    s.dir = await mkdtemp(join(tmpdir(), "worlds-open-anon-"));
    const env = {
      ...process.env, WORLDS_PORT: String(PORT), WORLDS_DATA_DIR: s.dir, WORLDS_DEV: "0", WORLDS_AUTH: "google", WORLDS_ROUTING: "path",
      WORLDS_SESSION_SECRET: SECRET_KEY, GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret",
      WORLDS_BASE_DOMAIN: PRIVATE, WORLDS_PUBLIC_ORIGIN: `https://${PRIVATE}`, WORLDS_DISABLE_WORKERS: "1", WORLDS_SEED: "0",
      WORLDS_DEPLOYERS: "", WORLDS_OWNER_BACKFILL: "", WORLDS_OPEN_HOST: OPEN, WORLDS_OPEN_ORIGIN: OPEN_ORIGIN,
      WORLDS_OPEN_SITES: Object.keys(opts.sites).join(","), WORLDS_OPEN_ACCESS_TEAM: TEAM, WORLDS_OPEN_ACCESS_AUD: AUD,
      WORLDS_OPEN_ACCESS_CERTS_URL: `http://127.0.0.1:${s.certs.port}/cdn-cgi/access/certs`,
      WORLDS_OPEN_ANON_WRITES_PER_IP_PER_HOUR: String(PER_IP), WORLDS_OPEN_ANON_WRITES_PER_SITE_PER_HOUR: String(PER_SITE),
      WORLDS_TURNSTILE_SECRET: "", WORLDS_TURNSTILE_VERIFY_URL: "",
      ...opts.env,
    } as Record<string, string>;
    s.proc = Bun.spawn(["bun", "server/index.ts"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
    await waitUp(BASE);
    s.owner = mintOwner(env, OWNER);
    s.notFound = await answer(await at(OPEN, "GET", "/definitely-not-here"));
    for (const [site, rules] of Object.entries(opts.sites)) await deploy(site, rules);
  });

  afterAll(async () => {
    s.proc?.kill();
    s.certs?.stop(true);
    await rm(s.dir, { recursive: true, force: true });
  });

  return { s, at, priv, privItems, post, openGet, sessionCookie, rows };
}

const code = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code];

describe("open origin anonymous writes", () => {
  const PUB = `apub-${RUN}`;
  const FLOOD = `aflood-${RUN}`;
  let verifyHits: string[] = [];
  const verify = Bun.serve({
    port: 0,
    async fetch(req) {
      const form = new URLSearchParams(await req.text());
      verifyHits.push(form.get("secret") ?? "");
      return Response.json({ success: form.get("secret") === TURNSTILE_SECRET && form.get("response") === "good-token" });
    },
  });
  const w = world({
    env: { WORLDS_TURNSTILE_SECRET: TURNSTILE_SECRET, WORLDS_TURNSTILE_VERIFY_URL: `http://127.0.0.1:${verify.port}/siteverify` },
    sites: { [PUB]: PUB_RULES, [FLOOD]: { box: { read: "public", write: "anonymous", per_ip_per_hour: 100 } } },
  });
  afterAll(() => verify.stop(true));

  interface Client { ws: WebSocket; frames: Record<string, any>[]; send(f: object): void }
  const connect = (site: string): Promise<Client> => new Promise((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${w.s.port}/api/v1/socket?site=${site}`, { headers: { host: OPEN, origin: OPEN_ORIGIN } } as never);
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

  test("an anonymous create from the site's page lands, and nobody sees who wrote it", async () => {
    const c = await connect(PUB);
    c.send({ op: "sub", id: "g", kind: "db", collection: "guestbook" });
    await frame(c, (f) => f.op === "ack" && f.id === "g");

    const res = await w.post(PUB, "guestbook", { name: "Ana", msg: "hello there" }, "198.51.100.1");
    expect(res.status).toBe(200);
    const made = (await res.json()) as Doc;
    expect(made.data).toEqual({ name: "Ana", msg: "hello there" });
    expect(made.created_by).toBeUndefined();

    const ev = await frame(c, (f) => f.op === "event" && f.id === "g");
    expect(ev.type).toBe("create");
    expect(ev.doc).toMatchObject({ id: made.id, data: { name: "Ana", msg: "hello there" } });
    expect(ev.doc.created_by).toBeUndefined();
    c.ws.close();

    const listed = (await (await w.openGet(PUB, "/api/v1/db/guestbook")).json()) as { items: Doc[] };
    expect(listed.items.map((d) => d.id)).toEqual([made.id]);
    expect(listed.items[0]!.created_by).toBeUndefined();

    const [stored] = await w.privItems(PUB, "guestbook");
    expect(stored!.created_by).toMatch(/^anon:[0-9a-f]{16}$/);
  });

  test("the same visitor gets the same anon author within a day, another visitor a different one", async () => {
    const a1 = await (await w.post(PUB, "loose", { n: 1 }, "198.51.100.20")).json() as Doc;
    const a2 = await (await w.post(PUB, "loose", { n: 2 }, "198.51.100.20")).json() as Doc;
    const b = await (await w.post(PUB, "loose", { n: 3 }, "198.51.100.21")).json() as Doc;
    const by = new Map((await w.privItems(PUB, "loose")).map((d) => [d.id, d.created_by]));
    expect(by.get(a1.id)).toBe(by.get(a2.id)!);
    expect(by.get(b.id)).not.toBe(by.get(a1.id)!);
  });

  test("a create without this origin's Origin, or from another site, is the constant 404", async () => {
    const before = (await w.privItems(PUB, "guestbook")).length;
    const body = { name: "Eve", msg: "hi" };
    const probes: [string, Response][] = [
      ["no origin", await w.post(PUB, "guestbook", body, "198.51.100.2", { origin: "" })],
      ["foreign origin", await w.post(PUB, "guestbook", body, "198.51.100.2", { origin: "https://evil.test" })],
      ["http origin", await w.post(PUB, "guestbook", body, "198.51.100.2", { origin: `http://${OPEN}` })],
      ["cross-site", await w.post(PUB, "guestbook", body, "198.51.100.2", { "sec-fetch-site": "cross-site" })],
      ["same-site", await w.post(PUB, "guestbook", body, "198.51.100.2", { "sec-fetch-site": "same-site" })],
      ["form post", await w.post(PUB, "guestbook", "name=Eve", "198.51.100.2", { "content-type": "application/x-www-form-urlencoded" })],
      ["text/plain", await w.post(PUB, "guestbook", JSON.stringify(body), "198.51.100.2", { "content-type": "text/plain" })],
      ["no site", await w.post("", "guestbook", body, "198.51.100.2")],
      ["?site=", await w.post(PUB, "guestbook", body, "198.51.100.2", {}, "POST", `?site=${PUB}`)],
      ["unknown site", await w.post(`nope-${RUN}`, "guestbook", body, "198.51.100.2")],
    ];
    for (const [probe, res] of probes) expect({ probe, ...(await answer(res)) }).toEqual({ probe, ...w.s.notFound! });
    expect(await w.privItems(PUB, "guestbook")).toHaveLength(before);
  });

  test("strings are plain text and the fields are held to the rule", async () => {
    const ip = "198.51.100.3";
    expect(await code(await w.post(PUB, "guestbook", { name: "x", msg: "<script>alert(1)</script>" }, ip))).toEqual([400, "invalid_request"]);
    expect(await code(await w.post(PUB, "guestbook", { name: "x".repeat(41), msg: "hi" }, ip))).toEqual([400, "invalid_request"]);
    expect(await code(await w.post(PUB, "guestbook", { name: "x", msg: "hi", url: "https://spam.test" }, ip))).toEqual([400, "invalid_request"]);
    expect(await code(await w.post(PUB, "guestbook", [1, 2], ip))).toEqual([400, "invalid_request"]);
    expect(await code(await w.post(PUB, "guestbook", "{not json", ip))).toEqual([400, "invalid_request"]);
    expect(await code(await w.post(PUB, "loose", { a: { b: "<i>" } }, ip))).toEqual([400, "invalid_request"]);
    expect(await code(await w.post(PUB, "loose", { "<k>": 1 }, ip))).toEqual([400, "invalid_request"]);
    expect(await code(await w.post(PUB, "loose", { a: { b: { c: { d: { e: 1 } } } } }, ip))).toEqual([400, "invalid_request"]);
    expect(await code(await w.post(PUB, "loose", Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, i])), ip))).toEqual([400, "invalid_request"]);
    expect(await code(await w.post(PUB, "loose", { text: "y".repeat(4100) }, ip))).toEqual([400, "invalid_request"]);
    expect(await code(await w.post(PUB, "loose", { text: "y".repeat(8000) }, ip))).toEqual([413, "payload_too_large"]);
    expect((await w.post(PUB, "rich", { html: "<b>fine</b>" }, ip)).status).toBe(200);
    // The refusals above gave their reservations back.
    expect((await w.post(PUB, "guestbook", { name: "x", msg: "ok" }, ip)).status).toBe(200);
    expect(JSON.stringify(await w.privItems(PUB, "guestbook"))).not.toContain("script");
  });

  test("each address gets per_ip_per_hour creates in a collection", async () => {
    for (let i = 0; i < 3; i++) expect((await w.post(PUB, "guestbook", { name: "f", msg: `m${i}` }, "198.51.100.4")).status).toBe(200);
    const over = await w.post(PUB, "guestbook", { name: "f", msg: "m3" }, "198.51.100.4");
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    const err = ((await over.json()) as { error: { code: string; message: string } }).error;
    expect(err.code).toBe("rate_limited");
    expect(err.message).toContain("guestbook");
    expect((await w.post(PUB, "guestbook", { name: "g", msg: "other address" }, "198.51.100.5")).status).toBe(200);
    expect((await w.privItems(PUB, "guestbook")).filter((d) => d.data.name === "f")).toHaveLength(3);
  });

  test("one address is capped across every site", async () => {
    const ip = "198.51.100.6";
    for (let i = 0; i < PER_IP; i++) expect((await w.post(FLOOD, "box", { i }, ip)).status).toBe(200);
    const over = await w.post(PUB, "guestbook", { name: "h", msg: "elsewhere" }, ip);
    expect(await code(over)).toEqual([429, "rate_limited"]);
    expect((await w.privItems(PUB, "guestbook")).some((d) => d.data.name === "h")).toBe(false);
  });

  test("a site is capped across every address", async () => {
    let made = (await w.privItems(FLOOD, "box")).length;
    for (let i = 0; made < PER_SITE; i++, made++) expect((await w.post(FLOOD, "box", { i }, `203.0.113.${i + 1}`)).status).toBe(200);
    const over = await w.post(FLOOD, "box", { i: "over" }, "203.0.113.200");
    const err = ((await over.json()) as { error: { code: string; message: string } }).error;
    expect([over.status, err.code]).toEqual([429, "rate_limited"]);
    expect(err.message).toContain("site");
    expect(await w.privItems(FLOOD, "box")).toHaveLength(PER_SITE);
  });

  test("max_docs caps the collection", async () => {
    expect((await w.post(PUB, "tiny", { n: 1 }, "198.51.100.7")).status).toBe(200);
    expect((await w.post(PUB, "tiny", { n: 2 }, "198.51.100.8")).status).toBe(200);
    expect(await code(await w.post(PUB, "tiny", { n: 3 }, "198.51.100.9"))).toEqual([429, "quota_exceeded"]);
    expect(await w.privItems(PUB, "tiny")).toHaveLength(2);
  });

  test("visitors can't replace, patch, delete or increment", async () => {
    const [doc] = await w.privItems(PUB, "guestbook");
    const ip = "198.51.100.10";
    const tries: [string, Response][] = [
      ["PUT", await w.post(PUB, "guestbook", { name: "x", msg: "y" }, ip, {}, "PUT", `/${doc!.id}`)],
      ["PUT new", await w.post(PUB, "guestbook", { name: "x", msg: "y" }, ip, {}, "PUT", "/fresh")],
      ["PATCH", await w.post(PUB, "guestbook", { msg: "y" }, ip, {}, "PATCH", `/${doc!.id}`)],
      ["DELETE", await w.post(PUB, "guestbook", undefined, ip, {}, "DELETE", `/${doc!.id}`)],
      ["increment", await w.post(PUB, "loose", { field: "n" }, ip, {}, "POST", `/${doc!.id}/increment`)],
    ];
    for (const [method, res] of tries) expect({ method, got: await code(res) }).toEqual({ method, got: [403, "forbidden"] });
    expect((await w.privItems(PUB, "guestbook")).find((d) => d.id === doc!.id)!.data).toEqual(doc!.data);
  });

  test("a collection without an anonymous rule refuses visitors", async () => {
    expect({ ...(await answer(await w.post(PUB, "private", { a: 1 }, "198.51.100.11"))) }).toEqual({ ...w.s.notFound! });
    expect({ ...(await answer(await w.post(PUB, "jobs", { a: 1 }, "198.51.100.11"))) }).toEqual({ ...w.s.notFound! });
    expect(await code(await w.post(PUB, "wishes", { wish: "a pony" }, "198.51.100.11"))).toEqual([401, "unauthorized"]);
    expect(await w.privItems(PUB, "private")).toEqual([]);
    expect(await w.privItems(PUB, "wishes")).toEqual([]);
  });

  test("a signed-in visitor creates in signed-in and anonymous collections under their handle", async () => {
    const cookie = await w.sessionCookie(FRIEND);
    const handle = FRIEND.split("@")[0];
    const wish = await w.post(PUB, "wishes", { wish: "a pony" }, "198.51.100.12", { cookie });
    expect(wish.status).toBe(200);
    expect(((await wish.json()) as Doc).created_by).toBeUndefined();
    expect((await w.privItems(PUB, "wishes")).map((d) => d.created_by)).toEqual([handle]);
    expect(await code(await w.post(PUB, "wishes", { wish: "x" }, "198.51.100.12", { cookie }, "PUT", "/w1"))).toEqual([403, "forbidden"]);
    expect({ ...(await answer(await w.post(PUB, "wishes", { wish: "x" }, "198.51.100.12", { cookie, origin: "https://evil.test" }))) }).toEqual({ ...w.s.notFound! });

    const signed = await w.post(PUB, "guestbook", { name: "Fr", msg: "signed" }, "198.51.100.12", { cookie });
    const id = ((await signed.json()) as Doc).id;
    expect((await w.privItems(PUB, "guestbook")).find((d) => d.id === id)!.created_by).toBe(handle);
    const shown = await (await w.openGet(PUB, `/api/v1/db/guestbook/${id}`)).text();
    expect(JSON.parse(shown).created_by).toBeUndefined();
    expect(shown).not.toContain(handle!);
  });

  test("expose_author shows an anonymous visitor as anonymous, never the hash", async () => {
    const res = await w.post(PUB, "signed", { note: "hi" }, "198.51.100.13");
    expect(((await res.json()) as Doc).created_by).toBe("anonymous");
    const text = await (await w.openGet(PUB, "/api/v1/db/signed")).text();
    expect(JSON.parse(text).items[0].created_by).toBe("anonymous");
    expect(text).not.toContain("anon:");
    const cookie = await w.sessionCookie(FRIEND);
    await w.post(PUB, "signed", { note: "me" }, "198.51.100.13", { cookie });
    const items = ((await (await w.openGet(PUB, "/api/v1/db/signed")).json()) as { items: Doc[] }).items;
    expect(items.map((d) => d.created_by).sort()).toEqual(["anonymous", FRIEND.split("@")[0]!].sort());
  });

  test("turnstile: a create needs a challenge that Cloudflare accepts", async () => {
    verifyHits = [];
    const ip = "198.51.100.14";
    expect(await code(await w.post(PUB, "shout", { msg: "no token" }, ip))).toEqual([403, "forbidden"]);
    expect(verifyHits).toEqual([]);
    expect(await code(await w.post(PUB, "shout", { msg: "bad" }, ip, { "cf-turnstile-response": "bad-token" }))).toEqual([403, "forbidden"]);
    const good = await w.post(PUB, "shout", { msg: "good" }, ip, { "cf-turnstile-response": "good-token" });
    expect(good.status).toBe(200);
    expect(verifyHits).toEqual([TURNSTILE_SECRET, TURNSTILE_SECRET]);
    expect((await w.privItems(PUB, "shout")).map((d) => d.data)).toEqual([{ msg: "good" }]);
  });

  test("no row holds the visitor's address", async () => {
    const ip = "192.0.2.77";
    expect((await w.post(PUB, "loose", { tag: "address check" }, ip)).status).toBe(200);
    for (const table of ["documents", "events"]) {
      const text = await w.rows(table, PUB);
      expect(text).toContain("address check");
      expect(text).not.toContain(ip);
    }
  });

  test("the owner deletes a visitor's document on the private origin", async () => {
    const res = await w.post(PUB, "loose", { tag: "moderate me" }, "198.51.100.15");
    const id = ((await res.json()) as Doc).id;
    const del = await w.priv("DELETE", `/api/v1/db/loose/${id}`, PUB);
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ deleted: true, id });
    const [gb] = await w.privItems(PUB, "guestbook");
    expect(await (await w.priv("DELETE", `/api/v1/db/guestbook/${gb!.id}`, PUB)).json()).toEqual({ deleted: true, id: gb!.id });
    expect((await w.openGet(PUB, `/api/v1/db/guestbook/${gb!.id}`)).status).toBe(404);
  });
});

describe("open origin anonymous writes without a Turnstile secret", () => {
  const SITE = `anots-${RUN}`;
  const w = world({ sites: { [SITE]: PUB_RULES } });

  test("a collection that needs Turnstile refuses every create with 503", async () => {
    const res = await w.post(SITE, "shout", { msg: "hi" }, "198.51.100.30", { "cf-turnstile-response": "good-token" });
    expect(await code(res)).toEqual([503, "maintenance"]);
    expect(await w.privItems(SITE, "shout")).toEqual([]);
    expect((await w.post(SITE, "guestbook", { name: "a", msg: "b" }, "198.51.100.30")).status).toBe(200);
  });
});
