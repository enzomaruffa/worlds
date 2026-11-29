import { config, RESERVED_SITES, SITE_NAME } from "../config";
import { sql, dbReady } from "../db";
import { serveSiteFiles } from "../sitefiles";
import { serveSdk } from "../sdkfile";

// Read on every request, so a site that stops being public stops being served at once.
async function openSite(name: string): Promise<{ spaFallback: boolean } | null> {
  if (!SITE_NAME.test(name) || RESERVED_SITES.has(name) || !config.openSites.includes(name) || !dbReady()) return null;
  const [row] = await sql`SELECT visibility, spa_fallback FROM sites WHERE name = ${name}`;
  return row?.visibility === "public" ? { spaFallback: !!row.spa_fallback } : null;
}

// Checked on the decoded path, since that is what the file lookup reads.
function servablePath(raw: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(raw);
  } catch {
    return false;
  }
  if (/[\\\0]/.test(path)) return false;
  return path.split("/").every((seg) => !seg.startsWith("."));
}

// /sites/<name>/<path…>
export async function serveOpenSite(req: Request, url: URL): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  const [, top, name, ...rest] = url.pathname.split("/");
  if (top !== "sites" || !name) return null;
  const path = `/${rest.join("/")}`;
  if (!servablePath(path)) return null;
  const site = await openSite(name);
  if (!site) return null;
  if (rest.length === 0) return new Response(null, { status: 301, headers: { location: `/sites/${name}/${url.search}` } });
  return serveSiteFiles(req, name, path, { scope: "public", spaFallback: async () => site.spaFallback });
}

export async function serveOpenSdk(req: Request, url: URL): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  if (url.pathname === "/worlds.js") return serveSdk("worlds.js", false);
  if (url.pathname === "/v1/worlds.js") return serveSdk("worlds.js", true);
  return null;
}

// /sites/<old/path>/… → /sites/<site>/… for sites that used to live under another path.
export async function redirectOldPath(req: Request, url: URL): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  for (const [from, to] of config.openRedirects) {
    const prefix = `/sites/${from}`;
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) continue;
    const rest = url.pathname.slice(prefix.length).replace(/^\//, "");
    return new Response(null, { status: 301, headers: { location: `/sites/${to}/${rest}${url.search}` } });
  }
  return null;
}
