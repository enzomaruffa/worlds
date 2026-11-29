import { spaFallback } from "./sites";
import { serveSiteFiles } from "./sitefiles";

export function serveSite(req: Request, site: string, pathname: string): Promise<Response | null> {
  return serveSiteFiles(req, site, pathname, { scope: "private", spaFallback: () => spaFallback(site) });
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
