import { WorldsError } from "../errors";
import { redirectOldPath, serveOpenSdk, serveOpenSite } from "./static";
import { serveOpenApi } from "./api";
import { serveOpenAuth } from "./auth";
import { serveOpenWrite } from "./write";
import { upgradeOpenSocket, type OpenSocketHost } from "./ws";

// The open origin: a few explicitly public sites, served to anyone. The only cookie it
// reads is its own optional sign-in session (./auth.ts). It never reads a private-origin
// cookie or an identity header, and must not import anything that does: the import
// graph from this file is checked by tests/exposure.test.ts.

type Route = (req: Request, url: URL, peer: string) => Promise<Response | null>;

const ROUTES: Route[] = [serveOpenSdk, redirectOldPath, serveOpenSite, serveOpenApi, serveOpenAuth, serveOpenWrite];

const NOT_FOUND_HEADERS = {
  "content-type": "text/plain; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

// Every refusal is this one response, so a hidden site answers exactly like a missing file.
export function openNotFound(): Response {
  return new Response("not found", { status: 404, headers: NOT_FOUND_HEADERS });
}

const HTML_CSP = "connect-src 'self'; frame-ancestors 'none'; base-uri 'self'";

function withOpenHeaders(res: Response): Response {
  res.headers.set("x-content-type-options", "nosniff");
  res.headers.set("referrer-policy", "strict-origin-when-cross-origin");
  if ((res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html")) {
    res.headers.set("content-security-policy-report-only", HTML_CSP);
  }
  return res;
}

export async function handleOpen(req: Request, sockets: OpenSocketHost): Promise<Response> {
  try {
    const url = new URL(req.url);
    if (await upgradeOpenSocket(req, url, sockets)) return undefined as never;
    for (const route of ROUTES) {
      const res = await route(req, url, sockets.peer);
      if (res) return withOpenHeaders(res);
    }
  } catch (e) {
    if (!(e instanceof WorldsError)) console.error(e);
  }
  return openNotFound();
}
