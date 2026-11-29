#!/usr/bin/env bun
// worlds — deploy a folder, get a website.
// Auth: in prod the gateway handles it (Cloudflare Access service token via
// `worlds login`); in dev there is no auth. The adapter lives behind authHeaders().

import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join, basename, resolve, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";

const API = process.env.WORLDS_URL ?? "http://worlds.localhost:8420";
const CREDS = join(homedir(), ".worlds", "credentials.json");

async function readCreds(): Promise<Record<string, unknown>> {
  return Bun.file(CREDS).json().catch(() => ({}));
}

// Merged, so the Access credentials and the bearer token live side by side.
async function saveCreds(patch: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(CREDS), { recursive: true });
  await writeFile(CREDS, `${JSON.stringify({ ...(await readCreds()), ...patch }, null, 2)}\n`, { mode: 0o600 });
  await chmod(CREDS, 0o600);
}

async function authHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = { "x-worlds-csrf": "1" };
  try {
    const creds = await Bun.file(CREDS).json();
    if (creds.mode === "cloudflared") {
      // Ask cloudflared for a fresh Access token (it manages login + expiry).
      const cf = Bun.which("cloudflared");
      const tok = cf && Bun.spawnSync([cf, "access", "token", `-app=${creds.app ?? API}`]).stdout.toString().trim();
      if (tok) headers["cf-access-token"] = tok;
    } else if (creds.cf_access_client_id) {
      headers["cf-access-client-id"] = creds.cf_access_client_id;
      headers["cf-access-client-secret"] = creds.cf_access_client_secret;
    }
    if (typeof creds.token === "string" && creds.token) headers.authorization = `Bearer ${creds.token}`;
  } catch {
    /* dev mode or not logged in; the server will say so */
  }
  return headers;
}

function fail(msg: string): never {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

async function api(method: string, path: string, body?: FormData | Record<string, unknown>): Promise<Record<string, unknown>> {
  const headers = await authHeaders();
  const isJson = body !== undefined && !(body instanceof FormData);
  if (isJson) headers["content-type"] = "application/json";
  const res = await fetch(`${API}${path}`, { method, headers, body: isJson ? JSON.stringify(body) : body }).catch((e) =>
    fail(`cannot reach ${API} (${e.message}) — is the server up?`),
  );
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = (data.error ?? {}) as { code?: string; message?: string };
    fail(`${err.code ?? res.status}: ${err.message ?? "request failed"}`);
  }
  return data;
}

function siteNameFromCwd(dir: string): string {
  return basename(dir).toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
}

async function cmdInit(name?: string): Promise<void> {
  const dir = name ? resolve(name) : process.cwd();
  if (name) await Bun.spawn(["mkdir", "-p", dir]).exited;
  const index = join(dir, "index.html");
  if (await Bun.file(index).exists()) fail("index.html already exists here");
  const site = siteNameFromCwd(dir);
  await Bun.write(
    index,
    `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${site}</title></head>
<body style="font-family: system-ui; max-width: 60ch; margin: 4rem auto">
  <h1>${site}</h1>
  <p>It's alive. Edit <code>index.html</code> and run <code>worlds deploy</code> again.</p>
  <script src="/worlds.js"></script>
  <script>worlds.me().then(me => document.body.insertAdjacentHTML("beforeend", "<p>hi, " + me.name + "</p>"))</script>
</body>
</html>
`,
  );
  await Bun.write(join(dir, ".world.json"), JSON.stringify({ description: "", category: "misc" }, null, 2) + "\n");
  console.log(`✓ scaffolded ${site} — run \`worlds deploy\`${name ? ` from ${name}/` : ""}`);
}

async function cmdDeploy(siteArg?: string, allowWiden = false): Promise<void> {
  const dir = process.cwd();
  if (!(await Bun.file(join(dir, "index.html")).exists())) fail("no index.html here — run `worlds init` first");
  const site = siteArg ?? siteNameFromCwd(dir);

  // build the bundle in tmp, not the project dir, so a crash never leaves an artifact behind
  const tarPath = join(tmpdir(), `world-deploy-${Date.now()}.tgz`);
  const tar = Bun.spawnSync(["tar", "-czf", tarPath, "--exclude", ".git", "-C", dir, "."]);
  if (tar.exitCode !== 0) fail("tar failed");
  try {
    const form = new FormData();
    form.set("site", site);
    if (allowWiden) form.set("allow_widen", "1");
    form.set("bundle", new Blob([await Bun.file(tarPath).arrayBuffer()]), "bundle.tgz");
    const out = await api("POST", "/api/v1/deploy", form);
    console.log(`✓ live at ${out.url}  (${out.files} files, ${Math.round(Number(out.bytes) / 1024)}KB)`);
  } finally {
    await Bun.spawn(["rm", "-f", tarPath]).exited;
  }
}

async function cmdList(): Promise<void> {
  const out = await api("GET", "/api/v1/sites");
  const items = out.items as { name: string; url: string; creator: { handle: string }; updated_at: string }[];
  if (!items.length) return console.log("no worlds yet — `worlds deploy` the first one");
  for (const s of items) {
    console.log(`${s.name.padEnd(24)} ${s.creator.handle.padEnd(16)} ${s.updated_at.slice(0, 10)}  ${s.url}`);
  }
}

async function cmdOpen(siteArg?: string): Promise<void> {
  const site = siteArg ?? siteNameFromCwd(process.cwd());
  const out = await api("GET", `/api/v1/sites/${site}`);
  Bun.spawn(["open", String(out.url)]);
  console.log(`✓ ${out.url}`);
}

async function cmdDelete(siteArg?: string, flag?: string): Promise<void> {
  const site = siteArg ?? siteNameFromCwd(process.cwd());
  if (flag !== "--yes") {
    fail(`this removes ${site}'s files, uploads, data and documents for good — re-run as \`worlds delete ${site} --yes\``);
  }
  const out = await api("DELETE", `/api/v1/sites/${site}`);
  console.log(`✓ deleted ${out.site} — the name is free again`);
}

async function cmdLogin(token?: string): Promise<void> {
  if (token !== undefined) {
    if (!/^wt_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/.test(token)) fail("that doesn't look like a Worlds token (wt_…)");
    await saveCreds({ token });
    console.log(`✓ token saved to ${CREDS} — every command now sends it`);
    return;
  }
  if (API.includes("localhost") || API.includes("127.0.0.1")) {
    console.log(`✓ local dev (${API}) — no login needed; you are dev@localhost`);
    return;
  }
  const cf = Bun.which("cloudflared");
  if (cf) {
    console.log(`opening a browser to sign in to ${API} …`);
    if (Bun.spawnSync([cf, "access", "login", API], { stdout: "inherit", stderr: "inherit" }).exitCode !== 0) {
      fail("cloudflared login failed");
    }
    if (!Bun.spawnSync([cf, "access", "token", `-app=${API}`]).stdout.toString().trim()) {
      fail("signed in, but couldn't mint an Access token — check the app URL");
    }
    await saveCreds({ mode: "cloudflared", app: API });
    console.log(`✓ logged in — cloudflared holds the token; \`worlds deploy\` will use it automatically`);
    return;
  }
  console.log(`cloudflared isn't installed. Install it (\`brew install cloudflared\`) and re-run \`worlds login\`,
or create an Access service token and save it:

  mkdir -p ~/.worlds && cat > ~/.worlds/credentials.json <<'EOF'
  {"cf_access_client_id": "…", "cf_access_client_secret": "…"}
  EOF`);
}

interface TokenItem {
  id: string;
  kind: string;
  label: string;
  site: string | null;
  collections: string[];
  ops: string[];
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

function option(name: string): string | undefined {
  const argv = process.argv;
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

const csv = (v: string | undefined): string[] => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

async function cmdToken(sub?: string, id?: string): Promise<void> {
  if (sub === "list") {
    const items = (await api("GET", "/api/v1/admin/tokens")).items as TokenItem[];
    if (!items.length) return console.log("no tokens yet — `worlds token create --site <s> …` makes a writer token");
    for (const t of items) {
      const state = t.revoked_at ? "revoked" : t.expires_at && Date.parse(t.expires_at) <= Date.now() ? "expired" : "active";
      const scope = t.kind === "writer" ? `${t.site} [${t.collections.join(",")}] (${t.ops.join(",")})` : "";
      console.log(`${t.id}  ${t.kind.padEnd(6)}  ${state.padEnd(7)}  ${t.label}  ${scope}`.trimEnd());
    }
    return;
  }
  if (sub === "create") {
    const site = option("site");
    const collections = csv(option("collections"));
    const ops = csv(option("ops"));
    if (!site || !collections.length || !ops.length) fail("usage: worlds token create --site <s> --collections a,b --ops create,upsert [--label l] [--expires-days n]");
    const days = option("expires-days");
    const out = await api("POST", "/api/v1/admin/tokens", {
      label: option("label") ?? `${site} writer`,
      site,
      collections,
      ops,
      ...(days !== undefined ? { expires_days: Number(days) } : {}),
    });
    console.log(`✓ writer token ${out.id} for ${site} — shown once, store it now:`);
    console.log(out.token);
    return;
  }
  if (sub === "revoke") {
    if (!id) fail("usage: worlds token revoke <id>");
    const out = await api("DELETE", `/api/v1/admin/tokens/${encodeURIComponent(id)}`);
    console.log(`✓ revoked ${out.id}`);
    return;
  }
  fail("usage: worlds token list | create --site <s> --collections a,b --ops create,upsert | revoke <id>");
}

const CHUNK_BYTES = 64 * 1024 * 1024;
const MB = 1024 * 1024;

async function sha256File(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// Worth another try: the connection dropped, the offset moved under us, or the server hiccuped.
const retryable = (e: unknown) => !(e instanceof HttpError) || e.status === 409 || e.status === 429 || e.status >= 500;

async function uploadOffset(id: string): Promise<number> {
  const res = await fetch(`${API}/api/v1/assets/uploads/${id}`, { method: "HEAD", headers: await authHeaders() });
  if (!res.ok) throw new HttpError(res.status, `HEAD ${res.status}`);
  return Number(res.headers.get("upload-offset"));
}

async function sendChunk(id: string, file: string, offset: number, end: number): Promise<number> {
  const res = await fetch(`${API}/api/v1/assets/uploads/${id}`, {
    method: "PATCH",
    headers: { ...(await authHeaders()), "upload-offset": String(offset), "content-type": "application/offset+octet-stream" },
    // A file-slice Blob body hangs Bun 1.3 fetch, so the chunk is read into memory.
    body: await Bun.file(file).slice(offset, end).arrayBuffer(),
  });
  const data = (await res.json().catch(() => ({}))) as { offset?: number; error?: { code?: string; message?: string } };
  if (!res.ok) throw new HttpError(res.status, `${data.error?.code ?? res.status}: ${data.error?.message ?? "chunk failed"}`);
  return Number(data.offset);
}

async function pushAsset(site: string, file: string, path: string): Promise<void> {
  const f = Bun.file(file);
  if (!(await f.exists())) fail(`no such file: ${file}`);
  const size = f.size;
  const sha256 = await sha256File(file);
  const start = await api("POST", `/api/v1/assets/${site}`, { path, size, sha256 });
  if (start.exists) return console.log(`= ${path} unchanged`);

  const id = String(start.upload_id);
  let offset = Number(start.offset);
  const resumedAt = offset;
  if (offset > 0) console.log(`  resuming ${path} at ${(offset / MB).toFixed(1)} MB`);
  const t0 = performance.now();
  const progress = () => {
    const pct = size ? Math.floor((offset * 100) / size) : 100;
    const secs = (performance.now() - t0) / 1000;
    const rate = secs > 0 ? (offset - resumedAt) / MB / secs : 0;
    process.stdout.write(`\r  ${path}  ${String(pct).padStart(3)}%  ${rate.toFixed(1)} MB/s   `);
  };
  progress();
  let attempt = 0;
  while (offset < size) {
    try {
      offset = await sendChunk(id, file, offset, Math.min(offset + CHUNK_BYTES, size));
      attempt = 0;
      progress();
    } catch (e) {
      if (!retryable(e) || ++attempt > 5) {
        process.stdout.write("\n");
        fail(`${path}: ${(e as Error).message}${attempt > 5 ? " (gave up after 5 retries)" : ""}`);
      }
      await Bun.sleep(1000 * 2 ** (attempt - 1));
      offset = await uploadOffset(id).catch(() => offset);
    }
  }
  const done = await api("POST", `/api/v1/assets/uploads/${id}/complete`, {});
  process.stdout.write("\n");
  console.log(`✓ ${path}  ${(size / MB).toFixed(1)} MB  ${done.url}`);
}

async function cmdAssets(args: string[]): Promise<void> {
  const [sub, site, ...rest] = args;
  const usage = "usage: worlds assets push <site> <file…> [--prefix dir/] | ls <site> | rm <site> <path>";
  if (!site) fail(usage);
  if (sub === "push") {
    const i = rest.indexOf("--prefix");
    let prefix = i >= 0 ? (rest[i + 1] ?? "") : "";
    if (prefix && !prefix.endsWith("/")) prefix += "/";
    const files = i >= 0 ? [...rest.slice(0, i), ...rest.slice(i + 2)] : rest;
    if (!files.length) fail(usage);
    for (const file of files) await pushAsset(site, file, `${prefix}${basename(file)}`);
    return;
  }
  if (sub === "ls") {
    const items = (await api("GET", `/api/v1/assets/${site}`)).items as { path: string; size: number; sha256: string; updated_at: string }[];
    if (!items.length) return console.log(`no assets on ${site} yet — \`worlds assets push ${site} <file>\``);
    for (const a of items) {
      console.log(`${a.path.padEnd(40)} ${`${(a.size / MB).toFixed(1)} MB`.padStart(10)}  ${a.sha256.slice(0, 12)}  ${a.updated_at.slice(0, 10)}`);
    }
    return;
  }
  if (sub === "rm") {
    const path = rest[0];
    if (!path) fail(usage);
    const out = await api("DELETE", `/api/v1/assets/${site}/${path.split("/").map(encodeURIComponent).join("/")}`);
    console.log(out.deleted ? `✓ removed ${path}` : `nothing at ${path}`);
    return;
  }
  fail(usage);
}

function printAccess(site: string, out: Record<string, unknown>): void {
  const shares = (out.shares as string[]) ?? [];
  console.log(`${site}: ${out.visibility}`);
  if (shares.length) console.log(`shared with: ${shares.join(", ")}`);
}

async function cmdVisibility(site?: string, mode?: string): Promise<void> {
  if (!site) fail("usage: worlds visibility <site> [members|restricted|public]");
  const path = `/api/v1/admin/sites/${encodeURIComponent(site)}`;
  if (!mode) return printAccess(site, await api("GET", `${path}/access`));
  printAccess(site, await api("PUT", `${path}/visibility`, { visibility: mode }));
}

async function cmdShare(site?: string, sub?: string, email?: string): Promise<void> {
  if (!site || !email || (sub !== "add" && sub !== "rm")) fail("usage: worlds share <site> add|rm <email>");
  const path = `/api/v1/admin/sites/${encodeURIComponent(site)}/shares`;
  printAccess(site, sub === "add"
    ? await api("POST", path, { email })
    : await api("DELETE", `${path}/${encodeURIComponent(email)}`));
}

const [cmd, arg, flag, extra] = process.argv.slice(2);
switch (cmd) {
  case "init": await cmdInit(arg); break;
  case "deploy": {
    const args = process.argv.slice(3);
    await cmdDeploy(args.find((a) => !a.startsWith("--")), args.includes("--allow-widen"));
    break;
  }
  case "delete": await cmdDelete(arg, flag); break;
  case "list": await cmdList(); break;
  case "open": await cmdOpen(arg); break;
  case "login": await cmdLogin(arg === "--token" ? (flag ?? "") : undefined); break;
  case "token": await cmdToken(arg, flag); break;
  case "assets": await cmdAssets(process.argv.slice(3)); break;
  case "visibility": await cmdVisibility(arg, flag); break;
  case "share": await cmdShare(arg, flag, extra); break;
  default:
    console.log(`worlds — deploy a folder, get a website

  worlds init [name]     scaffold an index.html (+ .world.json)
  worlds deploy [site]   tar the folder, ship it (defaults to folder name)
         --allow-widen   accept .world.json rules that open collections wider (read: public,
                         write: token|anonymous); needs an owner token (worlds login --token)
  worlds open [site]     open the site in a browser
  worlds list            all worlds
  worlds delete <site> --yes   remove a site you own — files, uploads, data, documents
  worlds login           CLI auth setup
  worlds login --token <wt_…>   save an owner token (sent with every command)
  worlds token list      your API tokens
  worlds token create --site <s> --collections a,b --ops create,upsert [--label l] [--expires-days n]
                         a writer token for a site you own (printed once)
  worlds token revoke <id>      revoke one of your tokens
  worlds assets push <site> <file…> [--prefix dir/]
                         upload big files (resumable) served at /<prefix><name>; needs an owner token
  worlds assets ls <site>       a site's assets
  worlds assets rm <site> <path>   remove one
  worlds visibility <site> [members|restricted|public]
                         who may view a site you own (no mode prints it)
  worlds share <site> add|rm <email>   let one more person view a restricted site

server: ${API} (override with WORLDS_URL)`);
}
