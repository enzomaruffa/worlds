import { sql } from "./db";
import { WorldsError } from "./errors";
import { eqParam, jsonEq, jsonNumber, jsonPath, jsonText, jsonValue } from "./dialect";

// Reading collections: the queries and the document envelope, with no access checks.
// A leaf: the open origin reads through it, so it must never import anything that reads
// an identity or a rule.

export const COLLECTION = /^[a-z0-9_-]{1,64}$/;

export interface DocRow {
  id: string;
  data: unknown;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export function envelope(r: DocRow): DocRow {
  return {
    id: r.id,
    data: r.data,
    created_by: r.created_by,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function checkCollection(c: string): void {
  if (!COLLECTION.test(c)) throw new WorldsError("invalid_request", "bad collection name");
}

// Filter grammar (frozen, deliberately small): {field: value | {gt,gte,lt,lte,ne,in}}, AND only.
const OPS: Record<string, string> = { gt: ">", gte: ">=", lt: "<", lte: "<=", ne: "<>" };

// Reject rather than clamp: `?limit=abc` is a caller bug, and a silent fallback to 50
// hides it. The value is interpolated into LIMIT, so it must be a real integer.
export function clampLimit(raw: string | null): number {
  if (raw === null || raw === "") return 50;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new WorldsError("invalid_request", "limit must be an integer between 1 and 100");
  }
  return n;
}

export async function readDoc(site: string, collection: string, id: string): Promise<DocRow> {
  const [row] = await sql`
    SELECT id, data, created_by, created_at, updated_at FROM documents
    WHERE site = ${site} AND collection = ${collection} AND id = ${id}`;
  if (!row) throw new WorldsError("not_found", "no such document");
  return envelope(row as DocRow);
}

export async function queryDocs(
  site: string,
  collection: string,
  params: URLSearchParams,
): Promise<{ items: DocRow[]; next_cursor: string | null }> {
  const limit = clampLimit(params.get("limit"));
  const cursor = params.get("cursor");
  const sort = params.get("sort");

  let filter: Record<string, unknown> = {};
  if (params.get("filter")) {
    try {
      filter = JSON.parse(params.get("filter")!);
    } catch {
      throw new WorldsError("invalid_request", "filter must be JSON");
    }
  }

  const conds: string[] = [];
  const args: unknown[] = [site, collection];
  const arg = (v: unknown) => `$${args.push(v)}`;
  const pathArg = (field: string) => arg(jsonPath(field));

  for (const [field, spec] of Object.entries(filter)) {
    if (!/^[\w.-]{1,128}$/.test(field)) throw new WorldsError("invalid_request", `bad filter field "${field}"`);
    // Lazy so an empty `in` (which compiles to a constant `false`) never allocates
    // a dangling path param the SQL won't reference.
    let pathSql: string | null = null;
    const path = () => (pathSql ??= pathArg(field));
    if (spec !== null && typeof spec === "object" && !Array.isArray(spec)) {
      for (const [op, v] of Object.entries(spec as Record<string, unknown>)) {
        if (op === "in" && Array.isArray(v)) {
          conds.push(
            v.length
              ? `(${v.map((x) => jsonEq("data", path(), arg(eqParam(x)))).join(" OR ")})`
              : "false",
          );
        } else if (op === "ne") {
          conds.push(`NOT ${jsonEq("data", path(), arg(eqParam(v)))}`);
        } else if (OPS[op]) {
          conds.push(
            typeof v === "number"
              ? `${jsonNumber("data", path())} ${OPS[op]} ${arg(v)}`
              : `${jsonText("data", path())} ${OPS[op]} ${arg(String(v))}`,
          );
        } else throw new WorldsError("invalid_request", `unknown filter op "${op}"`);
      }
    } else {
      conds.push(jsonEq("data", path(), arg(eqParam(spec))));
    }
  }

  // Default order is insertion order via the internal sequence `n` (keyset
  // cursors; timestamps are not precise enough after a JS Date round-trip).
  let order = "n ASC";
  if (sort) {
    const desc = sort.startsWith("-");
    const key = desc ? sort.slice(1) : sort;
    if (!/^[\w.-]{1,128}$/.test(key)) throw new WorldsError("invalid_request", "bad sort key");
    // Order on the typed JSON value, not its text: numbers then compare numerically,
    // so a leaderboard on `-score` puts 10 above 9 instead of "9" above "10".
    order = `${jsonValue("data", pathArg(key))} ${desc ? "DESC" : "ASC"}, n ASC`;
  }
  if (cursor) {
    // Sorted lists also page by the insertion-order tiebreak (documented v1 behavior).
    const n = Number(Buffer.from(cursor, "base64").toString());
    if (!Number.isFinite(n)) throw new WorldsError("invalid_request", "bad cursor");
    conds.push(`n > ${arg(n)}`);
  }

  const where = conds.length ? `AND ${conds.join(" AND ")}` : "";
  const rows = (await sql.unsafe(
    `SELECT n, id, data, created_by, created_at, updated_at FROM documents
     WHERE site = $1 AND collection = $2 ${where}
     ORDER BY ${order} LIMIT ${limit + 1}`,
    args as never[],
  )) as (DocRow & { n: string })[];

  const items = rows.slice(0, limit).map(envelope);
  let next: string | null = null;
  if (rows.length > limit) {
    next = Buffer.from(String(rows[limit - 1]!.n)).toString("base64");
  }
  return { items, next_cursor: next };
}

export async function collectionCounts(site: string): Promise<{ name: string; docs: number }[]> {
  const rows = await sql`
    SELECT collection AS name, count(*) AS docs
    FROM documents WHERE site = ${site}
    GROUP BY collection ORDER BY collection`;
  return rows.map((r: { name: string; docs: unknown }) => ({ name: r.name, docs: Number(r.docs) }));
}
