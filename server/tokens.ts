import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { sql, requireDb } from "./db";
import { WorldsError, json } from "./errors";
import { asText, jsonArg, jsonParam, NOW } from "./dialect";
import { COLLECTION } from "./dbapi";
import { bearerToken, rememberBearer, requireOwnerToken, tokenIdentity, type Identity } from "./identity";
import { getViewableSiteOr404 } from "./sites";
import { ownerEmail, requireSiteOwner } from "./ownership";

// wt_<id>_<secret>: id is 16 hex chars, secret is 32 random bytes as base64url (which
// may itself contain "_", so the id is read by position).
const TOKEN = /^wt_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;

export const TOKEN_KINDS = ["owner", "writer"] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];
export const WRITER_OPS = ["read", "create", "upsert", "patch", "delete"] as const;
export type WriterOp = (typeof WRITER_OPS)[number];

export interface TokenInfo {
  id: string;
  kind: TokenKind;
  label: string;
  site: string | null;
  collections: string[];
  ops: WriterOp[];
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface VerifiedToken extends TokenInfo {
  owner_email: string;
}

const MAX_EXPIRES_DAYS = 3650;
const LAST_USED_EVERY_MS = 60_000;
const lastUsedWrites = new Map<string, number>();

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

function info(r: Record<string, unknown>): TokenInfo {
  return {
    id: r.id as string,
    kind: r.kind as TokenKind,
    label: r.label as string,
    site: (r.site as string | null) ?? null,
    collections: (r.collections as string[]) ?? [],
    ops: (r.ops as WriterOp[]) ?? [],
    created_at: iso(r.created_at)!,
    expires_at: iso(r.expires_at),
    revoked_at: iso(r.revoked_at),
    last_used_at: iso(r.last_used_at),
  };
}

function stringList(v: unknown, what: string, valid: (s: string) => boolean): string[] {
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "string" && valid(x))) {
    throw new WorldsError("invalid_request", `${what} must be a non-empty array of valid names`);
  }
  return [...new Set(v as string[])];
}

export function expiresIn(days: unknown): Date | null {
  if (days === undefined || days === null) return null;
  const n = Number(days);
  if (!Number.isInteger(n) || n < 1 || n > MAX_EXPIRES_DAYS) {
    throw new WorldsError("invalid_request", `expires_days must be a whole number from 1 to ${MAX_EXPIRES_DAYS}`);
  }
  return new Date(Date.now() + n * 86_400_000);
}

export async function createToken(t: {
  kind: TokenKind;
  owner_email: string;
  label: string;
  site?: string | null;
  collections?: string[];
  ops?: string[];
  expires_at?: Date | null;
}): Promise<{ id: string; token: string }> {
  requireDb();
  if (!TOKEN_KINDS.includes(t.kind)) throw new WorldsError("invalid_request", "kind must be owner or writer");
  const email = typeof t.owner_email === "string" ? t.owner_email.trim().toLowerCase() : "";
  if (!email.includes("@")) throw new WorldsError("invalid_request", "owner_email must be an email");
  const label = typeof t.label === "string" ? t.label.trim() : "";
  if (!label || label.length > 100) throw new WorldsError("invalid_request", "label must be 1-100 characters");

  let site: string | null = null;
  let collections: string[] = [];
  let ops: string[] = [];
  if (t.kind === "writer") {
    if (typeof t.site !== "string" || !t.site) throw new WorldsError("invalid_request", "a writer token needs a site");
    site = t.site;
    collections = stringList(t.collections, "collections", (c) => COLLECTION.test(c));
    ops = stringList(t.ops, "ops", (o) => (WRITER_OPS as readonly string[]).includes(o));
  }

  const id = randomBytes(8).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  await sql.unsafe(
    `INSERT INTO tokens (id, secret_hash, kind, owner_email, label, site, collections, ops, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, ${jsonArg("$7")}, ${jsonArg("$8")}, $9)`,
    [id, sha256(secret), t.kind, email, label, site, jsonParam(collections), jsonParam(ops), t.expires_at ?? null],
  );
  return { id, token: `wt_${id}_${secret}` };
}

// The token if it exists, matches, and is neither revoked nor expired.
export async function verifyToken(raw: string): Promise<VerifiedToken | null> {
  const m = TOKEN.exec(raw);
  if (!m) return null;
  requireDb();
  const [id, secret] = [m[1]!, m[2]!];
  const [row] = (await sql`SELECT * FROM tokens WHERE id = ${id}`) as Record<string, unknown>[];
  if (!row) return null;
  const want = Buffer.from(row.secret_hash as string, "hex");
  const got = Buffer.from(sha256(secret), "hex");
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (row.revoked_at) return null;
  if (row.expires_at && new Date(row.expires_at as string).getTime() <= Date.now()) return null;

  const now = Date.now();
  if (now - (lastUsedWrites.get(id) ?? 0) >= LAST_USED_EVERY_MS) {
    lastUsedWrites.set(id, now);
    await sql.unsafe(`UPDATE tokens SET last_used_at = ${NOW} WHERE id = $1`, [id]);
  }
  return { ...info(row), owner_email: row.owner_email as string };
}

export async function listTokens(owner_email: string): Promise<TokenInfo[]> {
  requireDb();
  const rows = (await sql`
    SELECT id, kind, label, site, collections, ops, created_at, expires_at, revoked_at, last_used_at
    FROM tokens WHERE owner_email = ${owner_email.toLowerCase()} ORDER BY created_at DESC, id`) as Record<string, unknown>[];
  return rows.map(info);
}

// null owner_email revokes whoever's token it is: only the shell passes it.
export async function revokeToken(id: string, owner_email: string | null): Promise<TokenInfo | null> {
  requireDb();
  const [row] = (await sql.unsafe(
    `UPDATE tokens SET revoked_at = COALESCE(revoked_at, ${NOW})
     WHERE id = $1 AND (${asText("$2")} IS NULL OR owner_email = $2)
     RETURNING id, kind, label, site, collections, ops, created_at, expires_at, revoked_at, last_used_at`,
    [id, owner_email === null ? null : owner_email.toLowerCase()],
  )) as Record<string, unknown>[];
  return row ? info(row) : null;
}

// Resolves the request's bearer, if any, so identityFrom can answer synchronously.
// Only owner tokens act as a person on this origin; writer tokens never do.
export async function authenticate(req: Request): Promise<Identity | null> {
  const raw = bearerToken(req);
  if (raw === null) return null;
  const t = await verifyToken(raw);
  const who = t && t.kind === "owner" ? tokenIdentity(t.owner_email) : null;
  rememberBearer(req, who);
  return who;
}

// /api/v1/admin/tokens[/<id>]
export async function handleAdminTokens(req: Request, rest: string[]): Promise<Response> {
  const who = requireOwnerToken(req);
  const email = ownerEmail(who);
  if (rest.length === 0 && req.method === "GET") return json({ items: await listTokens(email) });
  if (rest.length === 0 && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") throw new WorldsError("invalid_request", "expected a JSON object");
    if (typeof body.site !== "string") throw new WorldsError("invalid_request", "site is required");
    requireSiteOwner(await getViewableSiteOr404(who, body.site), who, "update");
    return json(await createToken({
      kind: "writer",
      owner_email: email,
      label: body.label as string,
      site: body.site,
      collections: body.collections as string[],
      ops: body.ops as string[],
      expires_at: expiresIn(body.expires_days),
    }));
  }
  if (rest.length === 1 && req.method === "DELETE") {
    const t = await revokeToken(rest[0]!, email);
    if (!t) throw new WorldsError("not_found", `no token "${rest[0]}"`);
    return json(t);
  }
  throw new WorldsError("not_found", `no such endpoint: ${req.method} /api/v1/admin/tokens${rest.length ? "/" + rest.join("/") : ""}`);
}
