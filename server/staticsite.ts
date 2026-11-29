import { spaFallback } from "./sites";
import { serveSiteFiles } from "./sitefiles";

export function serveSite(req: Request, site: string, pathname: string): Promise<Response | null> {
  return serveSiteFiles(req, site, pathname, { scope: "private", spaFallback: () => spaFallback(site) });
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const SITE_404 = (site: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>404 · worlds</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;color:#eceef5;font:16px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
background:radial-gradient(1px 1px at 22px 38px,#fff9,transparent),radial-gradient(1px 1px at 148px 92px,#fff6,transparent),radial-gradient(1.5px 1.5px at 96px 176px,#fffa,transparent),radial-gradient(1px 1px at 214px 222px,#fff5,transparent),radial-gradient(900px 520px at 85% -10%,#e5a00d1c,transparent 70%),#07080d;
background-size:290px 290px,290px 290px,290px 290px,290px 290px,auto}
main{max-width:30rem;text-align:center}
.orbit{position:relative;width:132px;height:132px;margin:0 auto 28px;border:1px dashed #363c52;border-radius:50%}
.orbit::before{content:"";position:absolute;width:12px;height:12px;top:10px;left:20px;border-radius:50%;background:#e5a00d;box-shadow:0 0 14px #e5a00d}
.orbit::after{content:"";position:absolute;inset:36%;border-radius:50%;border:1px solid #363c52}
h1{margin:0 0 10px;font-size:clamp(26px,6vw,34px);line-height:1.1;letter-spacing:-.03em}
p{margin:0 0 10px;color:#a9afc2}
code{font:.9em ui-monospace,Menlo,monospace;color:#f5b631;background:#151824;border:1px solid #232736;border-radius:3px;padding:1px 6px}
b{color:#eceef5}
a{display:inline-block;margin-top:18px;padding:11px 18px;font-weight:600;font-size:14px;color:#140e02;background:#e5a00d;text-decoration:none;
clip-path:polygon(7px 0,100% 0,100% calc(100% - 7px),calc(100% - 7px) 100%,0 100%,0 7px)}
a:hover{background:#f5b631}
a:focus-visible{outline:none;box-shadow:inset 0 0 0 2px #140e02}
</style></head><body><main>
<div class="orbit" aria-hidden="true"></div>
<h1>this world doesn't exist (yet)</h1>
<p><code>worlds deploy</code> a folder named <b>${escapeHtml(site)}</b> and it will.</p>
<a href="/">← back to the universe</a>
</main></body></html>`;

export function siteNotFound(site: string): Response {
  return new Response(SITE_404(site), {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}
