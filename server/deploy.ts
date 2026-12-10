import { mkdir, rm, readdir, lstat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { LIMITS, RESERVED_SITES, SITE_NAME } from "./config";
import { WorldsError, json } from "./errors";
import { store } from "./blobstore";
import { identityFrom, requireCsrf, type Identity } from "./identity";
import { sql, dbReady } from "./db";
import { upsertSite, siteUrl, publishSiteDoc, getSite, parseManifestMeta, setScreenshot, THUMBNAIL_MODES } from "./sites";
import { allowDeploy } from "./ratelimit";
import { postDeploy } from "./postdeploy";
import { invalidatePolicies, parseManifestPolicies, sitePolicies, widenings, type SitePolicies } from "./policies";
import { requireDeployer, requireSiteOwner } from "./ownership";
import { accessChanged, canView } from "./access";
import { jsonArg, jsonParam, LAST_EVENT_SEQ } from "./dialect";
import { openRulesChanged } from "./open/ws";

// Ownership: the first uploader owns a site; only the owner can overwrite it
// (basic maintainer model). New sites are open to any allowed deployer.
async function requireOwner(site: string, who: Identity): Promise<void> {
  // Ownership lives in postgres, so without it there is no way to tell the owner from
  // anyone else — refuse rather than let a db blip open every site up to overwrite.
  if (!dbReady()) throw new WorldsError("maintenance", "database unavailable — deploys are paused");
  requireDeployer(who);
  const existing = await getSite(site);
  if (!existing) return;
  // The name is taken either way; who took it is only for those who can see the site.
  if (!(await canView(who, site))) throw new WorldsError("forbidden", `"${site}" is taken`);
  requireSiteOwner(existing, who, "update");
}

export interface DeployResult {
  site: string;
  url: string;
  deploy_id: string;
  files: number;
  bytes: number;
  created: boolean;
  // Things that were accepted but not as written — an unknown category, say. A deploy
  // is not refused over them, but the author has to hear about them somewhere.
  warnings: string[];
}

function validateSiteName(site: string): void {
  if (!SITE_NAME.test(site)) {
    throw new WorldsError("invalid_request", "site name must match ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ (max 63 chars)");
  }
  if (RESERVED_SITES.has(site)) throw new WorldsError("reserved_name", `"${site}" is reserved`);
}

// lstat, never stat: a tarball can carry a symlink (tar recreates it, and the entry
// name itself looks harmless), and following one would publish the target's bytes —
// any file the server can read — under the site, or copy it into the S3 bucket.
async function walk(dir: string, base = ""): Promise<{ path: string; size: number }[]> {
  const entries = await Promise.all((await readdir(dir)).map(async (name) => {
    const full = join(dir, name);
    const s = await lstat(full);
    if (s.isDirectory()) return walk(full, join(base, name));
    if (!s.isFile()) throw new WorldsError("invalid_request", `bundle entry is not a regular file: ${join(base, name)}`);
    return [{ path: join(base, name), size: s.size }];
  }));
  return entries.flat();
}

// A manifest that opens a collection past the signed-in members only takes effect when
// the owner asks for it from an owner token: a site page can deploy with the viewer's
// cookie, and must not be able to publish its own data.
async function guardWidening(site: string, policies: SitePolicies, who: Identity, allowWiden: boolean): Promise<boolean> {
  invalidatePolicies(site);
  const names = (await sql`
    SELECT collection FROM documents WHERE site = ${site}
    UNION SELECT collection FROM events WHERE site = ${site}`).map((r: { collection: string }) => r.collection);
  const widened = widenings(await sitePolicies(site), policies, names);
  if (!widened.length) return false;
  if (who.via !== "token" || !allowWiden) {
    const list = widened.map((w) => `"${w.collection}" (${[w.read && `read: ${w.read}`, w.write && `write: ${w.write}`].filter(Boolean).join(", ")})`);
    throw new WorldsError(
      "forbidden",
      `this deploy widens ${list.join(", ")}; to allow it, deploy with an owner token and allow_widen=1 (worlds deploy --allow-widen)`,
    );
  }
  return widened.some((w) => w.read);
}

// Shared tail: a populated `root` dir → atomic swap into production + records +
// fire-and-forget universe worker. Used by both the tarball and file-map paths.
async function finalizeDeploy(site: string, root: string, who: Identity, allowWiden = false): Promise<DeployResult> {
  const indexFile = Bun.file(join(root, "index.html"));
  if (!(await indexFile.exists())) {
    throw new WorldsError("invalid_request", "bundle must contain index.html at its root");
  }

  let manifest: unknown = {};
  const manifestFile = Bun.file(join(root, ".world.json"));
  if (await manifestFile.exists()) {
    manifest = await manifestFile.json().catch(() => ({}));
  }

  const files = await walk(root);
  const bytes = files.reduce((n, f) => n + f.size, 0);

  // Validated before the swap so a bad manifest leaves the previous deploy serving.
  const policies = parseManifestPolicies(manifest);
  const { meta, warnings } = parseManifestMeta(manifest, new Set(files.map((f) => f.path)));

  // The row lands before the files, so a new site is restricted from the first byte it serves.
  let created = false;
  if (dbReady()) {
    if (await guardWidening(site, policies, who, allowWiden)) {
      // With the policies in the same statement, the open origin never reads the new rule
      // with the old exposure.
      await sql.unsafe(
        `UPDATE sites SET policies = ${jsonArg("$2")}, exposed_from_seq = ${LAST_EVENT_SEQ} WHERE name = $1`,
        [site, jsonParam(policies)],
      );
      invalidatePolicies(site);
    }
    created = (await upsertSite(site, who, { ...meta, policies })).created;
    if (created) await accessChanged(site);
    await openRulesChanged(site);
  }

  await store.swapSite(site, root);

  const deployId = `dp_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  if (dbReady()) {
    await sql`
      INSERT INTO deploys (deploy_id, site, by_handle, by_name, files, bytes)
      VALUES (${deployId}, ${site}, ${who.handle}, ${who.name}, ${files.length}, ${bytes})`;
    // A bundled cover is the picture, full stop — no worker, no capture, live at once.
    const thumbnail = meta.thumbnail ?? "screenshot";
    if (!THUMBNAIL_MODES.has(thumbnail)) await setScreenshot(site, `${siteUrl(site).replace(/\/$/, "")}/${thumbnail}`);
    await publishSiteDoc(site, created);
    postDeploy(site, { thumbnail }).catch(() => {}); // embedding position + card picture, async
  }

  return { site, url: siteUrl(site), deploy_id: deployId, files: files.length, bytes, created, warnings };
}

// Tolerate a single wrapping directory (`tar -czf site.tgz my-site/`, or a dropped
// folder that carries its own name).
async function siteRoot(staged: string): Promise<string> {
  const top = await readdir(staged);
  if (top.length === 1) {
    const only = join(staged, top[0]!);
    if ((await lstat(only)).isDirectory()) return only;
  }
  return staged;
}

// CLI path: the tar.gz is the raw request body and the site rides in the query string.
// No upload body is ever multipart: Cloudflare's WAF scores form bodies and refuses
// ones that carry real HTML, while raw bodies of any type pass.
export async function handleDeploy(req: Request): Promise<Response> {
  requireCsrf(req);
  const who = identityFrom(req);
  if (!(req.headers.get("content-type") ?? "").startsWith("application/gzip")) {
    throw new WorldsError("invalid_request", "send the bundle as a raw application/gzip body with ?site=<name> (update the worlds CLI)");
  }
  const params = new URL(req.url).searchParams;
  const site = params.get("site") ?? "";
  const allowWiden = params.get("allow_widen") === "1";

  validateSiteName(site);
  const bundle = await req.blob();
  if (!bundle.size) throw new WorldsError("invalid_request", "missing bundle (tar.gz)");
  if (bundle.size > LIMITS.deployBytes) {
    throw new WorldsError("payload_too_large", `bundle exceeds ${LIMITS.deployBytes / 1024 / 1024}MB`);
  }
  await requireOwner(site, who);
  allowDeploy(site);

  // Stage: write the tarball, list-validate entries, then extract. The finally
  // always clears staging — including the wrapper left after a single-dir swap.
  const staged = store.stagingDir();
  await mkdir(staged, { recursive: true });
  try {
    const tarPath = join(staged, "_bundle.tgz");
    await Bun.write(tarPath, bundle);

    // Async spawn (NOT spawnSync) — a 100MB bundle would block the event loop for
    // the whole list + extract, stalling every other request and socket flush.
    const list = Bun.spawn(["tar", "-tzf", tarPath], { stdout: "pipe", stderr: "ignore" });
    const listing = await new Response(list.stdout).text();
    if ((await list.exited) !== 0) throw new WorldsError("invalid_request", "bundle is not a valid tar.gz");
    const entries = listing.split("\n").filter(Boolean);
    for (const e of entries) {
      if (e.startsWith("/") || e.split("/").includes("..")) {
        throw new WorldsError("invalid_request", `unsafe path in bundle: ${e}`);
      }
    }
    if (entries.filter((e) => !e.endsWith("/")).length > LIMITS.deployFiles) {
      throw new WorldsError("payload_too_large", `bundle exceeds ${LIMITS.deployFiles} files`);
    }

    const extract = Bun.spawn(["tar", "-xzf", tarPath, "-C", staged], { stdout: "ignore", stderr: "ignore" });
    const extractCode = await extract.exited;
    await rm(tarPath, { force: true });
    if (extractCode !== 0) throw new WorldsError("invalid_request", "failed to extract bundle");

    return json(await finalizeDeploy(site, await siteRoot(staged), who, allowWiden));
  } finally {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
  }
}

export type FileMap = Record<string, string | Uint8Array>;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

// A folder as JSON, shared by the MCP deploy_site tool and the browser deploy:
// path → text, or path → { "base64": "…" } for binary files.
export function parseFileMap(files: unknown): FileMap {
  if (typeof files !== "object" || files === null || Array.isArray(files)) {
    throw new WorldsError("invalid_request", "files must be an object of path → contents");
  }
  const map: FileMap = {};
  for (const [path, content] of Object.entries(files)) {
    const base64 = typeof content === "object" && content !== null ? (content as { base64?: unknown }).base64 : undefined;
    if (typeof content === "string") map[path] = content;
    else if (typeof base64 === "string" && BASE64.test(base64)) map[path] = Buffer.from(base64, "base64");
    else throw new WorldsError("invalid_request", `files["${path}"] must be a string or { "base64": "…" }`);
  }
  return map;
}

// Same validation + finalize as the tarball path.
export async function deployFileMap(site: string, files: FileMap, who: Identity, allowWiden = false): Promise<DeployResult> {
  validateSiteName(site);
  const names = Object.keys(files);
  if (!names.length) throw new WorldsError("invalid_request", "no files to deploy");
  if (names.length > LIMITS.deployFiles) {
    throw new WorldsError("payload_too_large", `more than ${LIMITS.deployFiles} files`);
  }
  let total = 0;
  for (const [p, content] of Object.entries(files)) {
    if (p.startsWith("/") || p.split("/").includes("..")) throw new WorldsError("invalid_request", `unsafe path: ${p}`);
    total += typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
  }
  if (total > LIMITS.deployBytes) throw new WorldsError("payload_too_large", "files exceed the deploy size limit");
  await requireOwner(site, who);
  allowDeploy(site);

  const staged = store.stagingDir();
  await mkdir(staged, { recursive: true });
  try {
    for (const [p, content] of Object.entries(files)) {
      const dest = join(staged, p);
      if (!dest.startsWith(staged)) throw new WorldsError("invalid_request", `unsafe path: ${p}`);
      await mkdir(dirname(dest), { recursive: true });
      await Bun.write(dest, content);
    }
    return await finalizeDeploy(site, await siteRoot(staged), who, allowWiden);
  } finally {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
  }
}

// Browser path (homepage drag-and-drop, the spawn tool): a JSON body
// { "site", "files", "allow_widen"? } with files in the parseFileMap shape.
export async function handleDeployFolder(req: Request): Promise<Response> {
  requireCsrf(req);
  const who = identityFrom(req);
  const body = (await req.json().catch(() => null)) as { site?: unknown; files?: unknown; allow_widen?: unknown } | null;
  if (typeof body !== "object" || body === null) {
    throw new WorldsError("invalid_request", 'expected a JSON body { "site": "<name>", "files": { "<path>": "<text>" | { "base64": "…" } } }');
  }
  return json(await deployFileMap(String(body.site ?? ""), parseFileMap(body.files), who, body.allow_widen === true));
}
