import { createHash, timingSafeEqual } from "node:crypto";
import { sql, requireDb } from "./db";
import { NOW } from "./dialect";

// Checking a token against the `tokens` table, and nothing that reads an identity: the
// open origin verifies writer tokens through this module.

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

const LAST_USED_EVERY_MS = 60_000;
const lastUsedWrites = new Map<string, number>();

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

export function tokenInfo(r: Record<string, unknown>): TokenInfo {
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
  return { ...tokenInfo(row), owner_email: row.owner_email as string };
}

export async function tokenLabels(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const rows = (await sql.unsafe(
    `SELECT id, label FROM tokens WHERE id IN (${unique.map((_, i) => `$${i + 1}`).join(", ")})`,
    unique,
  )) as { id: string; label: string }[];
  return new Map(rows.map((r) => [r.id, r.label]));
}
