import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config";
import type { CollectionRule } from "../policies";
import { chosenHandles } from "./redact";

// Optional sign-in for public sites. A Cloudflare Access application covers only /auth/login
// on the open host and forwards the visitor with a signed JWT, which is traded here for this
// origin's own session cookie. That session only ever makes someone a signed-in visitor of
// public sites. Its sealing key is derived under a label no private-origin token type uses,
// so neither origin's token unseals on the other.

export interface OpenSession {
  email: string;
  exp: number; // unix seconds
}

const SESSION_TTL_S = 30 * 24 * 60 * 60;
const SKEW_S = 60;
const KEYS_TTL_MS = 60 * 60 * 1000;
const UNKNOWN_KID_REFETCH_MS = 60 * 1000;
const CERTS_TIMEOUT_MS = 5000;
const SAFE_METHODS = new Set(["GET", "HEAD"]);

export function accessEnabled(): boolean {
  return !!(config.openAccessTeam && config.openAccessAud && config.openOrigin);
}

// An https origin lets the browser hold the cookie to this exact host, Secure and Path=/.
const COOKIE = config.openOrigin?.startsWith("https:") ? "__Host-wp_session" : "wp_session";
const COOKIE_ATTRS = "; Path=/; HttpOnly; Secure; SameSite=Lax";

let sealKey: Buffer | null = null;
function signature(payload: string): string {
  sealKey ??= createHmac("sha256", config.sessionSecret).update("worlds/open/v1/open-session").digest();
  return createHmac("sha256", sealKey).update(payload).digest("hex");
}

function seal(session: OpenSession & { iat: number }): string {
  const payload = Buffer.from(JSON.stringify({ ...session, typ: "open-session" })).toString("base64url");
  return `${payload}.${signature(payload)}`;
}

function unseal(token: string): OpenSession | null {
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const payload = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(signature(payload));
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<string, unknown>;
    if (s.typ !== "open-session" || typeof s.email !== "string" || !s.email || typeof s.exp !== "number") return null;
    return liveSession({ email: s.email, exp: s.exp });
  } catch {
    return null;
  }
}

export function liveSession(s: OpenSession | null): OpenSession | null {
  return s && s.exp * 1000 > Date.now() ? s : null;
}

// The browser's Origin, when it sends one, must be this origin. An unsafe request must also
// not say it came from another site.
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin !== null && origin !== config.openOrigin) return false;
  if (SAFE_METHODS.has(req.method)) return true;
  const site = req.headers.get("sec-fetch-site");
  return site === null || site === "same-origin";
}

// For writes a visitor makes without a token: the browser must name this origin, which it
// always does on a POST, so a page on another site can't post from its visitors' browsers.
export function sentFromThisOrigin(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  return req.headers.get("origin") === config.openOrigin && (site === null || site === "same-origin");
}

// The visitor's open session, from this origin's own cookie and nothing else.
export function openSessionFrom(req: Request): OpenSession | null {
  if (!accessEnabled() || !sameOrigin(req)) return null;
  for (const m of (req.headers.get("cookie") ?? "").matchAll(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`, "g"))) {
    const s = unseal(m[1]!.trim());
    if (s) return s;
  }
  return null;
}

export function openReadable(rule: CollectionRule | null, session: OpenSession | null): boolean {
  return rule?.read === "public" || (rule?.read === "signed-in" && !!liveSession(session));
}

// The same handle the private origin's `me` shows: the one the person chose, else their
// email's local part.
export async function openIdentity(s: OpenSession): Promise<{ email: string; handle: string }> {
  const canonical = s.email.split("@")[0]!;
  return { email: s.email, handle: (await chosenHandles([canonical])).get(canonical) ?? canonical };
}

let accessKeys = new Map<string, CryptoKey>();
let fetchedAt = 0;
let inflight: Promise<void> | null = null;

async function loadKeys(): Promise<void> {
  fetchedAt = Date.now();
  const url = config.openAccessCertsUrl ?? `https://${config.openAccessTeam}/cdn-cgi/access/certs`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(CERTS_TIMEOUT_MS), redirect: "error" });
    if (!res.ok) return;
    const body = (await res.json()) as { keys?: unknown };
    const next = new Map<string, CryptoKey>();
    for (const k of Array.isArray(body.keys) ? (body.keys as Record<string, unknown>[]) : []) {
      if (k?.kty !== "RSA" || typeof k.kid !== "string" || typeof k.n !== "string" || typeof k.e !== "string") continue;
      if ((k.alg !== undefined && k.alg !== "RS256") || (k.use !== undefined && k.use !== "sig")) continue;
      try {
        const jwk: JsonWebKey = { kty: "RSA", n: k.n, e: k.e, alg: "RS256", ext: true };
        next.set(k.kid, await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
      } catch { /* a key that doesn't import verifies nothing */ }
    }
    accessKeys = next;
  } catch { /* unreachable or malformed: keep the keys we had */ }
}

async function accessKey(kid: string): Promise<CryptoKey | null> {
  const age = Date.now() - fetchedAt;
  if (age > KEYS_TTL_MS || (!accessKeys.has(kid) && age > UNKNOWN_KID_REFETCH_MS)) {
    inflight ??= loadKeys().finally(() => { inflight = null; });
    await inflight;
  }
  return accessKeys.get(kid) ?? null;
}

function jsonPart(part: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(Buffer.from(part, "base64url").toString());
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// The verified email in an Access JWT, or null. RS256 only, against the team's own keys.
export async function verifyAccessJwt(jwt: string | null): Promise<string | null> {
  if (!jwt || jwt.length > 16 * 1024) return null;
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) return null;
  const [h, p, s] = parts as [string, string, string];
  const header = jsonPart(h);
  if (header?.alg !== "RS256" || typeof header.kid !== "string") return null;
  const key = await accessKey(header.kid);
  if (!key) return null;
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, Buffer.from(s, "base64url"), Buffer.from(`${h}.${p}`)))) return null;

  const c = jsonPart(p);
  if (!c) return null;
  const now = Date.now() / 1000;
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(config.openAccessAud)) return null;
  if (c.iss !== `https://${config.openAccessTeam}`) return null;
  if (typeof c.exp !== "number" || c.exp <= now) return null;
  for (const t of [c.nbf, c.iat]) if (t !== undefined && (typeof t !== "number" || t > now + SKEW_S)) return null;
  if (typeof c.email !== "string") return null;
  const email = c.email.trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+$/.test(email) ? email : null;
}

// Only back to a page of a public site on this origin.
function safeReturn(rd: string | null): string {
  if (!rd || rd.length > 2048 || !rd.startsWith("/sites/") || rd.includes("//") || /[\\\u0000-\u001f\u007f]/.test(rd)) return "/";
  return new URL(rd, config.openOrigin!).origin === config.openOrigin ? rd : "/";
}

const NO_STORE = { "cache-control": "no-store" };

const SIGN_IN_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sign in</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;box-sizing:border-box;background:#07080d;color:#eceef5;font:16px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}main{max-width:30rem;padding:28px 24px;border:1px solid #363c52;background:linear-gradient(135deg,transparent 9.9px,#363c52 9.9px,#363c52 11.1px,transparent 11.1px),linear-gradient(315deg,transparent 9.9px,#363c52 9.9px,#363c52 11.1px,transparent 11.1px),#0f1119;clip-path:polygon(14px 0,100% 0,100% calc(100% - 14px),calc(100% - 14px) 100%,0 100%,0 14px)}h1{margin:0 0 8px;font-size:22px;letter-spacing:-.02em}p{margin:0;color:#a9afc2}</style></head>
<body><main>
<h1>Sign-in didn't go through</h1>
<p>Sign-in on this site goes through Cloudflare Access, and this request didn't come from it.</p>
</main></body></html>`;

// GET /auth/login and POST /auth/logout. Anything else under /auth/ is the 404.
export async function serveOpenAuth(req: Request, url: URL): Promise<Response | null> {
  if (!accessEnabled() || !url.pathname.startsWith("/auth/") || !sameOrigin(req)) return null;
  if (url.pathname === "/auth/login" && req.method === "GET") {
    const email = await verifyAccessJwt(req.headers.get("cf-access-jwt-assertion"));
    if (!email) return new Response(SIGN_IN_PAGE, { status: 401, headers: { "content-type": "text/html; charset=utf-8", ...NO_STORE } });
    const iat = Math.floor(Date.now() / 1000);
    const token = seal({ email, iat, exp: iat + SESSION_TTL_S });
    return new Response(null, {
      status: 302,
      headers: { location: safeReturn(url.searchParams.get("rd")), "set-cookie": `${COOKIE}=${token}; Max-Age=${SESSION_TTL_S}${COOKIE_ATTRS}`, ...NO_STORE },
    });
  }
  if (url.pathname === "/auth/logout" && req.method === "POST") {
    return new Response(null, { status: 204, headers: { "set-cookie": `${COOKIE}=; Max-Age=0${COOKIE_ATTRS}`, ...NO_STORE } });
  }
  return null;
}
