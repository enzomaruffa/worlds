import { loadConnectors } from "./connectors";

const DEV_SESSION_SECRET = "insecure-dev-secret-change-me";

function emailList(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

// "handle:email,handle:email". A malformed entry refuses to boot rather than leave sites locked.
function ownerBackfill(raw: string | undefined): { handle: string; email: string }[] {
  return (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((pair) => {
    const i = pair.indexOf(":");
    const handle = pair.slice(0, i).trim().toLowerCase();
    const email = pair.slice(i + 1).trim().toLowerCase();
    if (i < 0 || !handle || !email.includes("@")) {
      throw new Error(`WORLDS_OWNER_BACKFILL: "${pair}" is not handle:email`);
    }
    return { handle, email };
  });
}

// "Static.Example.com:443." → "static.example.com".
function hostName(raw: string | undefined): string | null {
  const h = (raw ?? "").trim().toLowerCase().replace(/:\d*$/, "").replace(/\.+$/, "");
  return h || null;
}

function openRedirects(raw: string | undefined): [string, string][] {
  const out: [string, string][] = [];
  for (const pair of (raw ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const [from, to] = pair.split("=").map((p) => p.trim().replace(/^\/+|\/+$/g, ""));
    if (!from || !to || !/^[a-z0-9][a-z0-9._/-]*$/.test(from) || from.includes("..") || !/^[a-z0-9-]+$/.test(to)) {
      throw new Error(`WORLDS_OPEN_REDIRECTS: "${pair}" must look like old/path=site`);
    }
    out.push([from, to]);
  }
  return out;
}

function openOrigin(raw: string | undefined, host: string | null): string | null {
  if (!host) return null;
  if (!raw) return `https://${host}`;
  const u = new URL(raw);
  if (!/^https?:$/.test(u.protocol) || u.hostname !== host) {
    throw new Error(`WORLDS_OPEN_ORIGIN: "${raw}" must be an http(s) URL on WORLDS_OPEN_HOST (${host})`);
  }
  return u.origin;
}

// The Cloudflare Access team for open-origin sign-in, e.g. "team.cloudflareaccess.com".
function accessTeam(raw: string | undefined): string | null {
  const t = (raw ?? "").trim().toLowerCase();
  if (!t) return null;
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(t)) {
    throw new Error(`WORLDS_OPEN_ACCESS_TEAM: "${raw}" must be a bare hostname such as team.cloudflareaccess.com`);
  }
  return t;
}

function accessAud(raw: string | undefined): string | null {
  const a = (raw ?? "").trim().toLowerCase();
  if (!a) return null;
  if (!/^[0-9a-f]{16,128}$/.test(a)) throw new Error("WORLDS_OPEN_ACCESS_AUD must be the Access application's hex AUD tag");
  return a;
}

// Tests serve their own signing keys; nothing but a loopback URL is accepted.
function accessCertsUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const u = new URL(raw);
  if (!/^https?:$/.test(u.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) {
    throw new Error("WORLDS_OPEN_ACCESS_CERTS_URL must be a loopback http(s) URL");
  }
  return u.href;
}

// Tests stub the siteverify endpoint; nothing but a loopback URL is accepted.
function turnstileVerifyUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const u = new URL(raw);
  if (!/^https?:$/.test(u.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) {
    throw new Error("WORLDS_TURNSTILE_VERIFY_URL must be a loopback http(s) URL");
  }
  return u.href;
}

function onOff(name: string, raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "on") return true;
  if (v === "off") return false;
  throw new Error(`${name}: "${raw}" must be on or off`);
}

function defaultVisibility(raw: string | undefined): "members" | "restricted" {
  const v = (raw ?? "").trim().toLowerCase() || "restricted";
  if (v !== "members" && v !== "restricted") {
    throw new Error(`WORLDS_DEFAULT_VISIBILITY: "${raw}" must be members or restricted`);
  }
  return v;
}

function ownerBackfillDomain(raw: string | undefined): string | null {
  const d = (raw ?? "").trim().toLowerCase().replace(/^@/, "");
  if (!d) return null;
  if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(d)) {
    throw new Error(`WORLDS_OWNER_BACKFILL_DOMAIN: "${raw}" must be an email domain such as example.com`);
  }
  return d;
}

const OPEN_HOST = hostName(process.env.WORLDS_OPEN_HOST);

export const config = {
  port: Number(process.env.WORLDS_PORT ?? 8420),
  dataDir: process.env.WORLDS_DATA_DIR ?? "./data",
  // Remote app source: when set, deploys + uploads go to this S3 bucket and reads
  // fall through to the local bundle. Creds come from the standard AWS_* env vars.
  s3Bucket: process.env.WORLDS_S3_BUCKET,
  s3Region: process.env.WORLDS_S3_REGION,
  s3Endpoint: process.env.WORLDS_S3_ENDPOINT,
  // In dev any "<site>.<baseDomain>" Host works, e.g. mysite.worlds.localhost:8420.
  baseDomain: process.env.WORLDS_BASE_DOMAIN ?? "worlds.localhost",
  // dev stubs identity (no real auth) — explicit opt-in.
  dev: process.env.WORLDS_DEV === "1",
  // Postgres by default. `sqlite` runs the whole platform off one file under
  // WORLDS_DATA_DIR — no database server to operate, which is the point for a small
  // self-host or a single-pod deploy. Inferred from DATABASE_URL when it names a file.
  db: (process.env.WORLDS_DB ?? (/^(sqlite:|file:|\.?\/|[^:]+\.(db|sqlite3?)$)/.test(process.env.DATABASE_URL ?? "") ? "sqlite" : "postgres")) as "postgres" | "sqlite",
  databaseUrl: process.env.DATABASE_URL ?? "postgres://world:world@localhost:5499/world",
  // sqlite + WORLDS_S3_BUCKET: how often the database is snapshotted to the bucket, and
  // therefore how much a hard crash can lose. A graceful stop always snapshots first.
  dbSnapshotSeconds: Math.max(10, Number(process.env.WORLDS_DB_SNAPSHOT_SECONDS ?? 60)),
  geminiKey: process.env.GEMINI_API_KEY,
  slackToken: process.env.SLACK_BOT_TOKEN,
  // External services sites may call through the platform's own credential. See
  // server/connectors.ts for the shape; a malformed registry refuses to boot.
  connectors: loadConnectors(process.env.WORLDS_DEV === "1"),
  // When set, unrecognized hosts (e.g. a Cloudflare/ngrok tunnel) serve this site
  // at their root — lets you forward a single site over a non-wildcard tunnel.
  forwardSite: process.env.WORLDS_FORWARD_SITE || null,

  // "subdomain" (default): sites at <name>.<base>. "path": sites at <base>/app/<name>
  // — one origin, no wildcard DNS/cert needed (free behind Cloudflare). Trades
  // per-site origin isolation; fine inside the sign-in boundary.
  routing: (process.env.WORLDS_ROUTING ?? "subdomain") as "subdomain" | "path",

  // Auth: "google" = built-in Google sign-in (self-host default), "gateway" =
  // trust a verified-email header from an upstream proxy (e.g. behind IAP/CF Access).
  authMode: (process.env.WORLDS_AUTH ?? "google") as "google" | "gateway",
  googleClientId: process.env.GOOGLE_CLIENT_ID,
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
  // Restrict sign-in to these comma-separated domains/emails; empty = any Google account.
  allowedDomains: (process.env.WORLDS_ALLOWED_DOMAINS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  allowedEmails: (process.env.WORLDS_ALLOWED_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  // Who may deploy or delete sites at all; empty = anyone signed in.
  deployers: emailList(process.env.WORLDS_DEPLOYERS),
  // Assigns an owner email to sites that predate owner emails, matched by creator handle.
  ownerBackfill: ownerBackfill(process.env.WORLDS_OWNER_BACKFILL),
  // Then gives every site still without one `<creator>@<this domain>`.
  ownerBackfillDomain: ownerBackfillDomain(process.env.WORLDS_OWNER_BACKFILL_DOMAIN),
  defaultVisibility: defaultVisibility(process.env.WORLDS_DEFAULT_VISIBILITY),
  // `off`: nothing is ever served to a request without an identity. No open origin, no
  // `public` visibility, no writer tokens, and gateway mode refuses header-less requests.
  publicSites: onOff("WORLDS_PUBLIC_SITES", process.env.WORLDS_PUBLIC_SITES),
  // Site names an owner may set to `public`.
  openSites: (process.env.WORLDS_OPEN_SITES ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  // The open origin: requests for this Host are answered by server/open/ and nothing else.
  // Unset means there is no open origin.
  openHost: OPEN_HOST,
  openOrigin: openOrigin(process.env.WORLDS_OPEN_ORIGIN, OPEN_HOST),
  // `old/path=site,…`: /sites/old/path/… on the open origin answers 301 to /sites/site/….
  openRedirects: openRedirects(process.env.WORLDS_OPEN_REDIRECTS),
  // Optional sign-in on the open origin through a Cloudflare Access application that covers
  // only its /auth/login. Both set turns it on.
  openAccessTeam: accessTeam(process.env.WORLDS_OPEN_ACCESS_TEAM),
  openAccessAud: accessAud(process.env.WORLDS_OPEN_ACCESS_AUD),
  openAccessCertsUrl: accessCertsUrl(process.env.WORLDS_OPEN_ACCESS_CERTS_URL),
  // Cloudflare Turnstile, for collections whose rule sets `turnstile: true`. Unset refuses
  // every create into them.
  turnstileSecret: process.env.WORLDS_TURNSTILE_SECRET || null,
  turnstileVerifyUrl: turnstileVerifyUrl(process.env.WORLDS_TURNSTILE_VERIFY_URL),
  // HMAC key for the session cookie — MUST be set to a random value in production.
  // `||` so a present-but-empty var takes the dev value and trips the guard below.
  sessionSecret: process.env.WORLDS_SESSION_SECRET || DEV_SESSION_SECRET,
  // External origin for OAuth redirect_uri, e.g. https://world.example.com. Derived from the request if unset.
  publicOrigin: process.env.WORLDS_PUBLIC_ORIGIN || null,
};

// Google mode HMACs the session cookie and the screenshot render token with this key,
// so a known value lets anyone mint a session for any email. Refuse to boot instead.
// (Gateway mode takes identity from a proxy header and never consults it.)
if (config.authMode === "google" && !config.dev && config.sessionSecret === DEV_SESSION_SECRET) {
  throw new Error(
    "WORLDS_SESSION_SECRET is unset — set it to a random value (openssl rand -hex 32) " +
      "or run with WORLDS_DEV=1. Refusing to start with a publicly-known session key.",
  );
}

if (config.openHost && config.openHost === hostName(config.baseDomain)) {
  throw new Error("WORLDS_OPEN_HOST must differ from WORLDS_BASE_DOMAIN, or the platform would be served as the open origin");
}

if (!config.publicSites && (config.openHost || config.openSites.length > 0)) {
  throw new Error("WORLDS_PUBLIC_SITES=off: unset WORLDS_OPEN_HOST and WORLDS_OPEN_SITES, which only serve public sites");
}

if (!config.openAccessTeam !== !config.openAccessAud) {
  throw new Error("WORLDS_OPEN_ACCESS_TEAM and WORLDS_OPEN_ACCESS_AUD are set together, or not at all");
}
if (config.openAccessTeam && !config.openHost) throw new Error("WORLDS_OPEN_ACCESS_TEAM needs WORLDS_OPEN_HOST");
// Open-origin sessions are sealed with this key in every auth mode, gateway included.
if (config.openAccessTeam && !config.dev && config.sessionSecret === DEV_SESSION_SECRET) {
  throw new Error("WORLDS_OPEN_ACCESS_TEAM needs WORLDS_SESSION_SECRET set to a random value (openssl rand -hex 32)");
}

// The handle bundled sites are deployed under. No person signs in as it.
export const SEED_CREATOR = "world";

export const SITE_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export const RESERVED_SITES = new Set([
  "api", "www", "home", "hello", "assets", "uploads", "list", "mcp", "docs", "u",
]);

export const LIMITS = {
  docBytes: 256 * 1024,
  collectionsPerSite: 50,
  docsPerCollection: 50_000,
  uploadBytes: 25 * 1024 * 1024,
  uploadsPerSiteBytes: 1024 * 1024 * 1024,
  deployBytes: 100 * 1024 * 1024,
  deployFiles: 2000,
  deploysPerSitePerHour: 60,
  aiCompletionsPerUserPerDay: 200,
  aiImagesPerUserPerDay: 50,
  aiInputChars: 200_000,
  wsPayloadBytes: 16 * 1024,
  slackPerUserPerDay: 50,
  connectArgsBytes: 64 * 1024,
  connectCallsPerUserPerDay: 100,
  // The daily per-user cap does nothing about thirty people on one board at once.
  connectCallsPerSitePerHour: 200,
  assetBytes: 1024 * 1024 * 1024,
  assetsPerSiteBytes: 4 * 1024 * 1024 * 1024,
  assetChunkBytes: 64 * 1024 * 1024,
  tokenWritesPerMinute: 600,
  // Creates from open-origin visitors, anonymous or signed in there.
  anonWritesPerCollectionPerIpPerHour: 20, // when the rule sets no per_ip_per_hour
  anonWritesPerIpPerHour: 120,
  anonWritesPerSitePerHour: 2000,
  anonMaxDocs: 10_000, // when the rule sets no max_docs
  anonDocBytes: 4096, // when the rule sets no max_bytes
  anonDepth: 4, // when the rule declares no fields
  anonKeys: 32, // when the rule declares no fields
};

function positiveEnv(name: string): number | undefined {
  const n = Math.floor(Number(process.env[name]));
  return n > 0 ? n : undefined;
}

// Applied after the literal so build:docs can still print the defaults.
LIMITS.assetBytes = positiveEnv("WORLDS_ASSET_MAX_BYTES") ?? LIMITS.assetBytes;
LIMITS.assetsPerSiteBytes = positiveEnv("WORLDS_ASSETS_PER_SITE_BYTES") ?? LIMITS.assetsPerSiteBytes;
LIMITS.tokenWritesPerMinute = positiveEnv("WORLDS_OPEN_TOKEN_WRITES_PER_MIN") ?? LIMITS.tokenWritesPerMinute;
LIMITS.anonWritesPerIpPerHour = positiveEnv("WORLDS_OPEN_ANON_WRITES_PER_IP_PER_HOUR") ?? LIMITS.anonWritesPerIpPerHour;
LIMITS.anonWritesPerSitePerHour = positiveEnv("WORLDS_OPEN_ANON_WRITES_PER_SITE_PER_HOUR") ?? LIMITS.anonWritesPerSitePerHour;
