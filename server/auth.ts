import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "./config";
import { WorldsError } from "./errors";

// Built-in Google sign-in (OAuth 2.0 authorization-code flow) + a signed session
// cookie shared across *.<baseDomain>, so one sign-in covers every world. Active
// when WORLDS_AUTH=google (the self-host default). With WORLDS_AUTH=gateway an
// upstream proxy injects the verified email instead and these routes are unused.

// Path mode over https serves everything from one host, so the browser can enforce that the
// cookie is host-only and Secure: a sibling *.<domain> page can then neither set nor shadow it.
export const SESSION_COOKIE = config.routing === "path" && (config.publicOrigin?.startsWith("https:") ?? false)
  ? "__Host-world_session"
  : "world_session";
const SNAPSHOT_COOKIE = "world_snapshot";
export const SNAPSHOT_EMAIL = "snapshot@worlds.local";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISS = ["https://accounts.google.com", "accounts.google.com"];

// Two google sign-in flows share the same signed session cookie:
//   • code flow (loginUrl/callback) — needs a client id AND secret; classic redirect.
//   • GIS flow (signinPage + /auth/google) — needs ONLY a (public) client id: the
//     Google Identity Services button hands us an ID token we verify against Google's
//     JWKS. Lets a deploy reuse an existing public web client (no secret to obtain).
// GIS is used when a client id is set but no secret; code flow when both are set.
export function gisMode(): boolean {
  return config.authMode === "google" && !!config.googleClientId && !config.googleClientSecret;
}

export interface Session {
  email: string;
  snapshot?: boolean;
  site?: string; // a snapshot session's one viewable site
  name: string;
  picture: string;
}

// Every sealed token carries a type and is signed with a key derived for that type, so
// a state or render token can never be replayed as a session.
type TokenType = "session" | "snapshot" | "state" | "render";

const keys = new Map<TokenType, Buffer>();
function keyFor(typ: TokenType): Buffer {
  let k = keys.get(typ);
  if (!k) {
    k = createHmac("sha256", config.sessionSecret).update(`worlds/v2/${typ}`).digest();
    keys.set(typ, k);
  }
  return k;
}

function sign(typ: TokenType, payload: string): string {
  return createHmac("sha256", keyFor(typ)).update(payload).digest("hex");
}

function verify(typ: TokenType, payload: string, sig: string): boolean {
  const expected = sign(typ, payload);
  if (expected.length !== sig.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

// payload.sig where payload = base64url(JSON), carrying its own type and expiry.
function seal(typ: TokenType, obj: object): string {
  const payload = Buffer.from(JSON.stringify({ ...obj, typ })).toString("base64url");
  return `${payload}.${sign(typ, payload)}`;
}

function unseal<T>(token: string | undefined | null, typ: TokenType): T | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const payload = token.slice(0, dot);
  if (!verify(typ, payload, token.slice(dot + 1))) return null;
  try {
    const obj = JSON.parse(Buffer.from(payload, "base64url").toString()) as { exp?: number; typ?: string };
    if (obj.typ !== typ) return null;
    if (!obj.exp || obj.exp < Date.now()) return null;
    return obj as T;
  } catch {
    return null;
  }
}

// Every value sent under the name: a stale cookie set for another Domain can come first.
function readCookies(req: Request, name: string): string[] {
  const out: string[] = [];
  for (const m of (req.headers.get("cookie") ?? "").matchAll(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`, "g"))) {
    try {
      out.push(decodeURIComponent(m[1]!));
    } catch { /* malformed percent-escape — skip it, not a 500 */ }
  }
  return out;
}

function cookieAttrs(req: Request): string {
  const host = config.baseDomain.split(":")[0]!;
  // Path mode serves every site from one host, so the cookie has no reason to reach subdomains.
  const domain = host === "localhost" || config.routing === "path" ? "" : `; Domain=.${host}`;
  // Behind a TLS-terminating proxy/tunnel the server sees http; trust the configured
  // public origin (or the forwarded proto) so the cookie is still marked Secure.
  const https =
    new URL(req.url).protocol === "https:" ||
    req.headers.get("x-forwarded-proto") === "https" ||
    (config.publicOrigin?.startsWith("https:") ?? false);
  return `; Path=/; HttpOnly; SameSite=Lax${domain}${https ? "; Secure" : ""}`;
}

function sessionIn(req: Request, cookie: string, typ: TokenType): Session | null {
  for (const token of readCookies(req, cookie)) {
    const s = unseal<Session & { exp: number }>(token, typ);
    if (s && typeof s.email === "string" && s.email) return s;
  }
  return null;
}

export function snapshotFrom(req: Request): Session | null {
  const snap = sessionIn(req, SNAPSHOT_COOKIE, "snapshot");
  return snap && { ...snap, snapshot: true };
}

export function sessionFrom(req: Request): Session | null {
  return sessionIn(req, SESSION_COOKIE, "session") ?? snapshotFrom(req);
}

// Screenshot bot: postDeploy mints a short render token; the sign-in wall trades it
// for a brief HOST-ONLY snapshot session so headless Chrome can capture the (authed)
// site over localhost. Host-only (no Domain) so it works on localhost, not just the base domain.
// Both name the site being captured: the page's own JS runs in that session, so it may
// look at that site and nothing else.
export function mintRenderToken(site: string): string {
  return seal("render", { render: true, site, exp: Date.now() + 120_000 });
}
export function renderTokenSite(t: string | null | undefined): string | null {
  const r = unseal<{ render?: boolean; site?: unknown; exp: number }>(t, "render");
  return r?.render && typeof r.site === "string" && r.site ? r.site : null;
}
export function snapshotSetCookie(site: string): string {
  const session = seal("snapshot", { email: SNAPSHOT_EMAIL, name: "Snapshot", picture: "", site, exp: Date.now() + 120_000 });
  return `${SNAPSHOT_COOKIE}=${session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=120`;
}

function allowed(email: string): boolean {
  const e = email.toLowerCase();
  if (config.allowedEmails.includes(e)) return true;
  if (config.allowedDomains.includes(e.split("@")[1] ?? "")) return true;
  return config.allowedDomains.length === 0 && config.allowedEmails.length === 0; // no lists → any account
}

function origin(req: Request): string {
  return config.publicOrigin ?? new URL(req.url).origin;
}

// Only same-app http(s) targets: the base host, or a site host in subdomain mode. Browsers
// drop tabs and newlines from URLs and read "\" as "/", so either could turn a path into
// another origin.
function safeReturn(rd: string | undefined): string {
  if (!rd || /[\u0000-\u001f\u007f\\]/.test(rd)) return "/";
  const base = config.baseDomain.split(":")[0]!.toLowerCase();
  let u: URL;
  try {
    u = new URL(rd, config.publicOrigin ?? `https://${base}`);
  } catch {
    return "/";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "/";
  const host = u.hostname;
  if (host !== base && !(config.routing === "subdomain" && host.endsWith(`.${base}`))) return "/";
  return rd.startsWith("/") ? `${u.pathname}${u.search}${u.hash}` : u.href;
}

export function loginUrl(req: Request, rd: string): string {
  if (!config.googleClientId) {
    throw new WorldsError("internal", "sign-in is not configured (GOOGLE_CLIENT_ID unset)");
  }
  const state = seal("state", { rd: safeReturn(rd), exp: Date.now() + 10 * 60 * 1000 });
  const q = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: `${origin(req)}/auth/callback`,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  return `${GOOGLE_AUTH}?${q}`;
}

function redirect(location: string, setCookie?: string): Response {
  const headers: Record<string, string> = { location };
  if (setCookie) headers["set-cookie"] = setCookie;
  return new Response(null, { status: 302, headers });
}

// Google's signing keys, cached per the certs endpoint's Cache-Control max-age.
interface Jwk { kid: string; n: string; e: string; kty: string; alg?: string; use?: string }
let jwksCache: { keys: Jwk[]; exp: number } | null = null;

async function googleJwks(): Promise<Jwk[]> {
  if (jwksCache && jwksCache.exp > Date.now()) return jwksCache.keys;
  const res = await fetch(GOOGLE_CERTS);
  if (!res.ok) throw new WorldsError("upstream_error", "could not fetch Google signing keys");
  const { keys } = (await res.json()) as { keys: Jwk[] };
  const m = (res.headers.get("cache-control") ?? "").match(/max-age=(\d+)/);
  jwksCache = { keys, exp: Date.now() + (m ? Number(m[1]) * 1000 : 60 * 60 * 1000) };
  return keys;
}

// Verify a Google ID token (RS256) against the JWKS + iss/aud/exp/email_verified.
async function verifyGoogleIdToken(jwt: string): Promise<GoogleClaims> {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new WorldsError("unauthorized", "malformed credential");
  const [h, p, s] = parts as [string, string, string];
  let header: { alg?: string; kid?: string };
  try {
    header = JSON.parse(Buffer.from(h, "base64url").toString());
  } catch {
    throw new WorldsError("unauthorized", "bad credential header");
  }
  if (header.alg !== "RS256" || !header.kid) throw new WorldsError("unauthorized", "unexpected token alg");
  const jwk = (await googleJwks()).find((k) => k.kid === header.kid);
  if (!jwk) throw new WorldsError("unauthorized", "unknown signing key");
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk as unknown as JsonWebKey,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    Buffer.from(s, "base64url"),
    Buffer.from(`${h}.${p}`),
  );
  if (!ok) throw new WorldsError("unauthorized", "credential signature invalid");
  const claims = (decodeJwt(jwt) ?? {}) as GoogleClaims & { iss?: string; aud?: string; exp?: number };
  if (!claims.iss || !GOOGLE_ISS.includes(claims.iss)) throw new WorldsError("unauthorized", "wrong issuer");
  if (claims.aud !== config.googleClientId) throw new WorldsError("unauthorized", "wrong audience");
  if (!claims.exp || claims.exp * 1000 < Date.now()) throw new WorldsError("unauthorized", "credential expired");
  if (!claims.email || claims.email_verified === false) throw new WorldsError("unauthorized", "no verified email");
  return claims;
}

// The GIS sign-in wall page: a Google button that POSTs the ID token to /auth/google,
// then navigates to the (sanitized) return target. Self-contained, no build step.
function signinPage(rd: string): Response {
  const cid = config.googleClientId ?? "";
  // Interpolated into an inline <script>: JSON.stringify leaves "<" literal, so a
  // target containing "</script>" would close the block. \u form is inert as markup.
  const target = JSON.stringify(safeReturn(rd)).replace(
    /[<>&\u2028\u2029]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sign in · Worlds</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root { color-scheme: dark }
  * { box-sizing: border-box }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px 16px; color:#eceef5;
         font:16px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
         background:radial-gradient(1px 1px at 22px 38px,#fff9,transparent),radial-gradient(1px 1px at 148px 92px,#fff6,transparent),
           radial-gradient(1.5px 1.5px at 96px 176px,#fffa,transparent),radial-gradient(1px 1px at 214px 222px,#fff5,transparent),
           radial-gradient(900px 520px at 85% -10%,#e5a00d1c,transparent 70%),radial-gradient(800px 600px at -10% 10%,#6d5dfc17,transparent 70%),#07080d;
         background-size:290px 290px,290px 290px,290px 290px,290px 290px,auto,auto }
  .card { width:min(360px,100%); text-align:center; padding:40px 28px 32px; border:1px solid #363c52;
          background:linear-gradient(135deg,transparent 12.7px,#363c52 12.7px,#363c52 13.9px,transparent 13.9px),linear-gradient(315deg,transparent 12.7px,#363c52 12.7px,#363c52 13.9px,transparent 13.9px),#0f1119;
          clip-path:polygon(18px 0,100% 0,100% calc(100% - 18px),calc(100% - 18px) 100%,0 100%,0 18px) }
  .mark { display:block; width:44px; height:44px; margin:0 auto 14px; color:#e5a00d }
  h1 { margin:0 0 6px; font-size:30px; line-height:1.1; letter-spacing:-.03em; color:#e5a00d }
  p { margin:0 0 26px; color:#a9afc2; font-size:14px }
  #btn { display:flex; justify-content:center; min-height:44px }
  #err { margin-top:16px; color:#f87171; font-size:13px; min-height:1em }
</style></head><body>
<div class="card">
  <svg class="mark" viewBox="0 0 26 26" aria-hidden="true"><circle cx="13" cy="13" r="6.2" fill="currentColor"/><ellipse cx="13" cy="13" rx="11.6" ry="4" transform="rotate(-24 13 13)" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>
  <h1>Worlds</h1>
  <p>Sign in with Google to continue</p>
  <div id="g_id_onload" data-client_id="${cid}" data-callback="onCred" data-auto_prompt="true"></div>
  <div id="btn" class="g_id_signin" data-type="standard" data-theme="outline" data-size="large" data-shape="rectangular" data-text="signin_with" data-logo_alignment="center" data-width="280"></div>
  <div id="err"></div>
</div>
<script>
  const RD = ${target};
  function onCred(resp) {
    fetch("/auth/google", { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ credential: resp.credential }) })
      .then(r => r.ok ? (location.href = RD) : r.json().then(j => { document.getElementById("err").textContent = (j.error && j.error.message) || "sign-in failed"; }).catch(() => { document.getElementById("err").textContent = "sign-in failed"; }))
      .catch(() => { document.getElementById("err").textContent = "network error"; });
  }
</script>
<script src="https://accounts.google.com/gsi/client" async></script>
</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export async function handleAuth(req: Request, path: string): Promise<Response> {
  if (path === "/auth/login") {
    const rd = new URL(req.url).searchParams.get("rd") ?? "/";
    if (gisMode()) return signinPage(rd);
    return redirect(loginUrl(req, rd));
  }

  if (path === "/auth/google" && req.method === "POST") {
    const { credential } = (await req.json().catch(() => ({}))) as { credential?: string };
    if (!credential) throw new WorldsError("invalid_request", "missing credential");
    const claims = await verifyGoogleIdToken(credential);
    if (!allowed(claims.email!)) throw new WorldsError("forbidden", `${claims.email} is not allowed on this instance`);
    const session = seal("session", {
      email: claims.email,
      name: claims.name ?? "",
      picture: claims.picture ?? "",
      exp: Date.now() + SESSION_TTL_MS,
    });
    return new Response(JSON.stringify({ ok: true }), {
      headers: {
        "content-type": "application/json",
        "set-cookie": `${SESSION_COOKIE}=${session}; Max-Age=${SESSION_TTL_MS / 1000}${cookieAttrs(req)}`,
      },
    });
  }

  if (path === "/auth/logout") {
    if (req.method !== "POST") return new Response("use POST", { status: 405, headers: { allow: "POST" } });
    return new Response(null, {
      status: 204,
      headers: [
        ["set-cookie", `${SESSION_COOKIE}=; Max-Age=0${cookieAttrs(req)}`],
        ["set-cookie", `${SNAPSHOT_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`],
      ],
    });
  }

  if (path === "/auth/callback") {
    const url = new URL(req.url);
    const code = url.searchParams.get("code");
    const state = unseal<{ rd: string; exp: number }>(url.searchParams.get("state"), "state");
    if (!code || !state) return new Response("bad sign-in state", { status: 400 });

    const form = new URLSearchParams({
      code,
      client_id: config.googleClientId ?? "",
      client_secret: config.googleClientSecret ?? "",
      redirect_uri: `${origin(req)}/auth/callback`,
      grant_type: "authorization_code",
    });
    const tokenRes = await fetch(GOOGLE_TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
    });
    if (!tokenRes.ok) return new Response("sign-in failed at provider", { status: 502 });
    const { id_token } = (await tokenRes.json()) as { id_token?: string };
    // Trust the id_token: it came from Google directly over TLS via the code
    // exchange, so decoding the claims (no separate JWKS verify) is sufficient.
    const claims = id_token ? decodeJwt(id_token) : null;
    if (!claims?.email || claims.email_verified === false) {
      return new Response("sign-in failed: no verified email", { status: 403 });
    }
    if (!allowed(claims.email)) {
      return new Response(`${claims.email} is not allowed on this instance`, { status: 403 });
    }
    const session = seal("session", {
      email: claims.email,
      name: claims.name ?? "",
      picture: claims.picture ?? "",
      exp: Date.now() + SESSION_TTL_MS,
    });
    return redirect(safeReturn(state.rd), `${SESSION_COOKIE}=${session}; Max-Age=${SESSION_TTL_MS / 1000}${cookieAttrs(req)}`);
  }

  return new Response("not found", { status: 404 });
}

interface GoogleClaims {
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

function decodeJwt(jwt: string): GoogleClaims | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1]!, "base64url").toString()) as GoogleClaims;
  } catch {
    return null;
  }
}
