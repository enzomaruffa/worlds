import { join } from "node:path";
import { store } from "./blobstore";
import { serveStored } from "./serve";
import { spaFallback } from "./sites";
import { serveAsset } from "./assets";

// Caching: code/text (html/js/css/…) gets `no-cache` (revalidate every load) so
// overwrite-deploys propagate INSTANTLY; the ETag keeps that cheap — unchanged
// bytes 304 even across redeploys. Binary media (rarely changes) gets a real max-age.
// Everything is `private`: sites sit behind sign-in, so no shared cache may keep them.
// NOTE: Cloudflare's Browser-Cache-TTL can rewrite a max-age but respects no-cache.
const CODE = /\.(js|mjs|css|json|svg|txt|md|map|xml|webmanifest)$/i;
function cacheControl(path: string): string {
  // Vendored deps (e.g. three.js under /vendor/) are content-stable → cache long.
  if (path.includes("/vendor/")) return "private, max-age=86400";
  // Pages: revalidate. (Cloudflare treats no-cache HTML as dynamic and passes it through.)
  if (path.endsWith("/") || /\.(html?|wasm)$/i.test(path)) return "private, no-cache";
  // App code: Cloudflare edge-caches static extensions (.js/.css) even when the origin
  // says no-cache, rewriting browser TTL to hours. It DOES honor no-store, so use that
  // for code so overwrite-deploys are always instant (re-fetch is cheap; files are small).
  if (CODE.test(path)) return "private, no-store";
  // Binary media (images/models/audio/fonts): stable, cacheable.
  return "private, max-age=3600";
}

export async function serveSite(req: Request, site: string, pathname: string): Promise<Response | null> {
  let path = decodeURIComponent(pathname);
  if (path.endsWith("/")) path += "index.html";

  const tryServe = async (p: string): Promise<Response | null> => {
    const st = await store.readSite(site, p);
    return st ? await serveStored(req, st, { cacheControl: cacheControl(p) }) : null;
  };

  let res = await tryServe(path);
  if (res) return res;

  res = await serveAsset(req, site, path, cacheControl(path));
  if (res) return res;

  // Extensionless pretty paths: /about -> /about.html, then /about/index.html.
  if (!path.includes(".", path.lastIndexOf("/"))) {
    for (const candidate of [`${path}.html`, join(path, "index.html")]) {
      res = await tryServe(candidate);
      if (res) return res;
    }
  }

  if (await spaFallback(site)) {
    res = await tryServe("index.html");
    if (res) return res;
  }
  return null;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const SITE_404 = (site: string) => `<!doctype html>
<meta charset="utf-8"><title>404 · worlds</title>
<style>body{font:15px/1.6 ui-monospace,monospace;background:#101012;color:#e4e4e7;display:grid;place-items:center;min-height:100vh}a{color:#e5a00d}</style>
<div><h1>this world doesn't exist (yet)</h1>
<p><code>worlds deploy</code> a folder named <b>${escapeHtml(site)}</b> and it will.</p>
<p><a href="/">← back to the universe</a></p></div>`;

export function siteNotFound(site: string): Response {
  return new Response(SITE_404(site), {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}
