import { config } from "./config";

// "Host:port." → "host"; "[::1]:8420" → "::1".
export function bareHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    h = h.slice(1, end > 0 ? end : undefined);
  } else if (h.indexOf(":") === h.lastIndexOf(":")) {
    h = h.split(":")[0]!;
  }
  return h.replace(/\.+$/, "");
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);
export function isLoopback(host: string): boolean {
  return LOOPBACK.has(bareHost(host));
}

function hostHeader(req: Request): string {
  return (req.headers.get("host") ?? new URL(req.url).host).toLowerCase();
}

// The origin a browser page served by this server has. Subdomain mode gives each site its
// own origin, so only the scheme comes from the public origin there.
function ownOrigin(req: Request): string {
  const host = hostHeader(req);
  if (!config.publicOrigin) {
    const url = new URL(req.url);
    const scheme = url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https" ? "https:" : "http:";
    return `${scheme}//${host}`;
  }
  const pub = new URL(config.publicOrigin);
  return (config.routing === "path" ? pub.origin : `${pub.protocol}//${host}`).toLowerCase();
}

// True when the request carries an Origin that is not this server's own. A request with
// no Origin (curl, the CLI, an MCP client) is not a browser cross-site request.
export function foreignOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return false;
  return ownOrigin(req) !== origin.toLowerCase();
}
