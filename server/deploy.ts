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

export async function handleDeploy(req: Request): Promise<Response> {
  requireCsrf(req);
  const who = identityFrom(req);

  const form = await req.formData().catch(() => {
    throw new WorldsError("invalid_request", "expected multipart form data");
  });
  const site = String(form.get("site") ?? "");
  const bundle = form.get("bundle");
  const allowWiden = form.get("allow_widen") === "1";

  validateSiteName(site);
  if (!(bundle instanceof Blob)) throw new WorldsError("invalid_request", "missing bundle (tar.gz)");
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

    // Tolerate single-directory tarballs (tar -czf site.tgz my-site/).
    let root = staged;
    const top = await readdir(staged);
    if (top.length === 1) {
      const only = join(staged, top[0]!);
      if ((await lstat(only)).isDirectory()) root = only;
    }

    return json(await finalizeDeploy(site, root, who, allowWiden));
  } finally {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
  }
}

// Programmatic path (MCP / drag-drop): a { "path/in/site": content } map instead
// of a tarball. Same validation + finalize as the CLI path.
export async function deployFileMap(site: string, files: Record<string, string>, who: Identity): Promise<DeployResult> {
  validateSiteName(site);
  const names = Object.keys(files);
  if (!names.length) throw new WorldsError("invalid_request", "no files to deploy");
  if (names.length > LIMITS.deployFiles) {
    throw new WorldsError("payload_too_large", `more than ${LIMITS.deployFiles} files`);
  }
  let total = 0;
  for (const [p, content] of Object.entries(files)) {
    if (p.startsWith("/") || p.split("/").includes("..")) throw new WorldsError("invalid_request", `unsafe path: ${p}`);
    total += content.length;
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
    return await finalizeDeploy(site, staged, who);
  } finally {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
  }
}

// Browser drag-and-drop path: multipart/form-data where each file field's NAME is
// its relative path and its value is the (binary-safe) file Blob — so the web
// deploy page can ship games with GLB/PNG assets, no CLI or tarball needed.
export async function handleDeployFolder(req: Request): Promise<Response> {
  requireCsrf(req);
  const who = identityFrom(req);
  const form = await req.formData().catch(() => {
    throw new WorldsError("invalid_request", "expected multipart form data");
  });
  const site = String(form.get("site") ?? "");
  const allowWiden = form.get("allow_widen") === "1";
  validateSiteName(site);
  await requireOwner(site, who);
  allowDeploy(site);

  const staged = store.stagingDir();
  await mkdir(staged, { recursive: true });
  try {
    let count = 0, total = 0;
    for (const [path, raw] of form.entries()) {
      if (path === "site" || path === "allow_widen") continue;
      const blob = raw as unknown as Blob;
      if (!blob || typeof blob.arrayBuffer !== "function") continue; // text field → skip; the rest are file Blobs
      if (path.startsWith("/") || path.split("/").includes("..")) throw new WorldsError("invalid_request", `unsafe path: ${path}`);
      const dest = join(staged, path);
      if (!dest.startsWith(staged)) throw new WorldsError("invalid_request", `unsafe path: ${path}`);
      if (++count > LIMITS.deployFiles) throw new WorldsError("payload_too_large", `more than ${LIMITS.deployFiles} files`);
      total += blob.size;
      if (total > LIMITS.deployBytes) throw new WorldsError("payload_too_large", `bundle exceeds ${LIMITS.deployBytes / 1024 / 1024}MB`);
      await mkdir(dirname(dest), { recursive: true });
      await Bun.write(dest, blob); // binary-safe write
    }
    if (!count) throw new WorldsError("invalid_request", "no files to deploy");
    // tolerate a single wrapping directory (a folder upload carries its own name)
    let root = staged;
    const top = await readdir(staged);
    if (top.length === 1) {
      const only = join(staged, top[0]!);
      if ((await lstat(only)).isDirectory()) root = only;
    }
    return json(await finalizeDeploy(site, root, who, allowWiden));
  } finally {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
  }
}
