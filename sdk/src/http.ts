import { WorldsError } from "./error";
import { isOpen, openOrigin, openSiteName, originPending } from "./origin";

// Custom header forces a CORS preflight → same-origin only. Auth is the gateway's
// session cookie; sites never carry tokens. In path-routing mode (sites at
// /app/<site>/), the page shares the apex origin, so declare the site explicitly.
// Which site this page IS. Subdomain mode puts it in the first hostname label; path
// mode puts every site on one hostname and distinguishes them by `/app/<site>/`, so
// reading the hostname there returns the apex for all of them.
export function currentSite(): string | null {
  if (typeof location === "undefined") return null;
  const open = openSiteName();
  if (open) return open;
  const m = location.pathname.match(/^\/app\/([^/]+)/);
  if (m) return decodeURIComponent(m[1]!);
  return location.hostname.split(".")[0] || null;
}

function siteHeaders(): Record<string, string> {
  if (typeof location === "undefined") return {};
  // Only in path mode: in subdomain mode the Host already says which site is calling.
  const m = location.pathname.match(/^\/app\/([^/]+)/);
  return m ? { "x-worlds-site": m[1]! } : {};
}
export const HEADERS: Record<string, string> = { "x-worlds-csrf": "1", ...siteHeaders() };
// The open origin serves every site from one root, so the page names itself there too.
void openOrigin.then((o) => { if (o) HEADERS["x-worlds-site"] = openSiteName()!; });

export interface CallOpts {
  headers?: Record<string, string>;
}

export async function call(method: string, path: string, body?: unknown, opts: CallOpts = {}): Promise<any> {
  if (originPending()) await openOrigin;
  const init: RequestInit = { method, headers: { ...HEADERS, ...(opts.headers ?? {}) } };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    (init.headers as Record<string, string>)["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (e) {
    throw new WorldsError("internal", `network error: ${(e as Error).message}`, 0);
  }

  if (res.status === 401 && !isOpen()) {
    // Session expired: sites never handle auth — bounce through sign-in.
    location.assign(`/auth/login?rd=${encodeURIComponent(location.href)}`);
    throw new WorldsError("unauthorized", "session expired, redirecting", 401);
  }
  if (res.status === 204) return null;

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = (data && data.error) || {};
    // The open origin refuses with a bare 404, never an envelope.
    const code = err.code || (isOpen() && res.status === 404 ? "not_found" : "internal");
    throw new WorldsError(code, err.message || res.statusText, res.status, err.retry_after);
  }
  return data;
}
