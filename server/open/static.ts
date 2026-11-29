import { config } from "../config";
import { serveSiteFiles } from "../sitefiles";
import { serveSdk } from "../sdkfile";
import { openSite } from "./site";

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
