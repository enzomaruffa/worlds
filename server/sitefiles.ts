import { join } from "node:path";
import { store } from "./blobstore";
import { serveStored } from "./serve";

// Reading a site's deployed files and assets. A leaf: the open origin serves through it,
// so it must never import anything that reads an identity.

export type CacheScope = "private" | "public";

// Caching: code/text (html/js/css/…) gets `no-cache` (revalidate every load) so
// overwrite-deploys propagate INSTANTLY; the ETag keeps that cheap — unchanged
// bytes 304 even across redeploys. Binary media (rarely changes) gets a real max-age.
// Sites behind sign-in are `private`, so no shared cache may keep them; the open origin's are `public`.
// NOTE: Cloudflare's Browser-Cache-TTL can rewrite a max-age but respects no-cache.
const CODE = /\.(js|mjs|css|json|svg|txt|md|map|xml|webmanifest)$/i;
function lifetime(path: string): string {
  // Vendored deps (e.g. three.js under /vendor/) are content-stable → cache long.
  if (path.includes("/vendor/")) return "max-age=86400";
  // Pages: revalidate. (Cloudflare treats no-cache HTML as dynamic and passes it through.)
  if (path.endsWith("/") || /\.(html?|wasm)$/i.test(path)) return "no-cache";
  // App code: Cloudflare edge-caches static extensions (.js/.css) even when the origin
  // says no-cache, rewriting browser TTL to hours. It DOES honor no-store, so use that
  // for code so overwrite-deploys are always instant (re-fetch is cheap; files are small).
  if (CODE.test(path)) return "no-store";
  // Binary media (images/models/audio/fonts): stable, cacheable.
  return "max-age=3600";
}

export function cacheControl(path: string, scope: CacheScope = "private"): string {
  return `${scope}, ${lifetime(path)}`;
}

const ASSET_SEGMENT = /^[\w][\w.\- ]*$/;

export function validAssetPath(p: string): boolean {
  if (!p || p.length > 512 || p.includes("..")) return false;
  const segments = p.split("/");
  return segments.length <= 8 && segments.every((s) => ASSET_SEGMENT.test(s));
}

// Served only when the bundle has no file at `path`; the caller picks the cache policy.
export async function serveAsset(req: Request, site: string, path: string, cacheControl: string): Promise<Response | null> {
  const rel = path.replace(/^\/+/, "");
  if (!validAssetPath(rel)) return null;
  const st = await store.readAsset(site, rel);
  return st ? serveStored(req, st, { cacheControl }) : null;
}

export interface SiteFilesOptions {
  scope: CacheScope;
  spaFallback: () => Promise<boolean>;
}

export async function serveSiteFiles(req: Request, site: string, pathname: string, opts: SiteFilesOptions): Promise<Response | null> {
  let path = decodeURIComponent(pathname);
  if (path.endsWith("/")) path += "index.html";

  const tryServe = async (p: string): Promise<Response | null> => {
    const st = await store.readSite(site, p);
    return st ? await serveStored(req, st, { cacheControl: cacheControl(p, opts.scope) }) : null;
  };

  let res = await tryServe(path);
  if (res) return res;

  res = await serveAsset(req, site, path, cacheControl(path, opts.scope));
  if (res) return res;

  // Extensionless pretty paths: /about -> /about.html, then /about/index.html.
  if (!path.includes(".", path.lastIndexOf("/"))) {
    for (const candidate of [`${path}.html`, join(path, "index.html")]) {
      res = await tryServe(candidate);
      if (res) return res;
    }
  }

  if (await opts.spaFallback()) {
    res = await tryServe("index.html");
    if (res) return res;
  }
  return null;
}
