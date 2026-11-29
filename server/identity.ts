import { config } from "./config";
import { WorldsError } from "./errors";
import { sessionFrom, type Session } from "./auth";

export interface Identity {
  email: string;
  handle: string; // email local-part, lowercased — frozen rule (creator URLs)
  name: string;
  avatar: string;
  via?: "cookie" | "token" | "gateway" | "dev";
  snapshot?: string; // the one site a screenshot session may look at
}

// Deterministic avatar from the email (Gravatar if they have one, identicon
// fallback) — no avatar header exists on the gateway, so derive one.
export function avatarFor(email: string): string {
  const hash = new Bun.CryptoHasher("md5").update(email.trim().toLowerCase()).digest("hex");
  return `https://www.gravatar.com/avatar/${hash}?d=identicon&s=200`;
}

// Title-case a handle into a default display name (overridable via profile).
export function deriveName(handle: string): string {
  return handle
    .split(".")
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
}

// In gateway mode an upstream proxy (oauth2-proxy / IAP / CF Access) injects a
// verified email header; in google mode we read our own signed session cookie.
const EMAIL_HEADERS = ["x-auth-request-email", "cf-access-authenticated-user-email"];

function mk(email: string, name?: string, picture?: string): Identity {
  const handle = email.split("@")[0]!.toLowerCase();
  return { email, handle, name: name || deriveName(handle), avatar: picture || avatarFor(email) };
}

export function gatewayEmail(req: Request): string | null {
  for (const h of EMAIL_HEADERS) {
    const email = req.headers.get(h);
    if (email) return email;
  }
  return null;
}

export function sessionIdentity(s: Session): Identity {
  const who: Identity = { ...mk(s.email, s.name, s.picture), via: "cookie" };
  if (s.snapshot && s.site) who.snapshot = s.site;
  return who;
}

// Gateway mode trusts no cookie of its own, so the server vets the screenshot browser's
// snapshot session once per request (loopback callers only) and identityFrom reads it here.
const snapshots = new WeakMap<Request, Identity>();

export function rememberSnapshot(req: Request, s: Session): void {
  snapshots.set(req, sessionIdentity(s));
}

// Only the wt_ prefix counts: a gateway may forward its own Authorization header.
const BEARER = /^Bearer\s+(wt_\S*)\s*$/i;

export function bearerToken(req: Request): string | null {
  return BEARER.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
}

// The lookup needs the database, so the server resolves a bearer once per request
// (tokens.ts `authenticate`) and identityFrom stays synchronous.
const bearers = new WeakMap<Request, Identity | null>();

export function rememberBearer(req: Request, who: Identity | null): void {
  bearers.set(req, who);
}

export function tokenIdentity(email: string): Identity {
  return { ...mk(email), via: "token" };
}

export function identityFrom(req: Request): Identity {
  if (bearerToken(req) !== null) {
    const who = bearers.get(req);
    if (!who) throw new WorldsError("unauthorized", "invalid, expired or revoked token");
    return who;
  }

  // Dev: stub identity (a header may still override, for impersonation in tests).
  if (config.dev) return { ...mk(req.headers.get("x-auth-request-email") || "dev@localhost"), via: "dev" };

  if (config.authMode === "gateway") {
    const email = gatewayEmail(req);
    if (email) return { ...mk(email), via: "gateway" };
    const snap = snapshots.get(req);
    if (snap) return snap;
    throw new WorldsError("unauthorized", "no verified identity on request");
  }

  // google: our signed session cookie carries the verified Google identity.
  const s = sessionFrom(req);
  if (!s) throw new WorldsError("unauthorized", "sign in required");
  return sessionIdentity(s);
}

// Site pages share the platform origin and the viewer's cookie, so admin actions
// accept nothing a browser attaches on its own.
export function requireOwnerToken(req: Request): Identity {
  const who = identityFrom(req);
  if (who.via !== "token") throw new WorldsError("forbidden", "admin actions need an owner token");
  return who;
}

export function requireCsrf(req: Request): void {
  // Custom header forces a CORS preflight; same-origin only by design.
  if (!req.headers.get("x-worlds-csrf")) {
    throw new WorldsError("invalid_request", "missing X-Worlds-Csrf header");
  }
}
