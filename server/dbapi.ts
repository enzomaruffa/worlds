import { sql, requireDb, emitChange } from "./db";
import { LIMITS } from "./config";
import { WorldsError, json } from "./errors";
import type { Identity } from "./identity";
import { asText, jsonArg, jsonIncrement, jsonMerge, jsonParam, jsonPath, jsonSize, monotonicNow, timestampEq } from "./dialect";
import { checkIncrementField, checkRuleBody, readableFilter, requireRead, requireWrite } from "./rules";
import { checkCollection, collectionCounts, envelope, queryDocs, readDoc, type DocRow } from "./dbquery";

export { clampLimit, COLLECTION } from "./dbquery";

function checkDoc(data: unknown): asserts data is Record<string, unknown> {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new WorldsError("invalid_request", "document must be a JSON object");
  }
  if (JSON.stringify(data).length > LIMITS.docBytes) {
    throw new WorldsError("payload_too_large", `document exceeds ${LIMITS.docBytes / 1024}KB`);
  }
}

async function checkQuotas(site: string, collection: string, maxDocs: number | undefined): Promise<void> {
  const [c] = await sql`
    SELECT count(DISTINCT collection) AS collections,
           count(*) FILTER (WHERE collection = ${collection}) AS docs
    FROM documents WHERE site = ${site}`;
  if (Number(c.docs) >= LIMITS.docsPerCollection) {
    throw new WorldsError("quota_exceeded", `collection has ${LIMITS.docsPerCollection} docs`);
  }
  if (maxDocs !== undefined && Number(c.docs) >= maxDocs) {
    throw new WorldsError("quota_exceeded", `"${collection}" is capped at ${maxDocs} docs`);
  }
  if (Number(c.collections) >= LIMITS.collectionsPerSite && Number(c.docs) === 0) {
    throw new WorldsError("quota_exceeded", `site has ${LIMITS.collectionsPerSite} collections`);
  }
}

export async function createDoc(site: string, collection: string, body: unknown, who: Identity) {
  requireDb();
  checkCollection(collection);
  const rule = await requireWrite(site, collection, who, "create");
  checkDoc(body);
  await checkRuleBody(site, collection, rule, body);
  await checkQuotas(site, collection, rule?.max_docs);
  const id = `doc_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const [row] = await sql.unsafe(
    `INSERT INTO documents (site, collection, id, data, created_by)
     VALUES ($1, $2, $3, ${jsonArg("$4")}, $5)
     RETURNING id, data, created_by, created_at, updated_at`,
    [site, collection, id, jsonParam(body), who.handle],
  );
  const doc = envelope(row as DocRow);
  await emitChange(site, collection, "create", doc);
  return json(doc);
}

export async function getDoc(site: string, collection: string, id: string, who: Identity) {
  requireDb();
  checkCollection(collection);
  await requireRead(site, collection, who);
  return json(await readDoc(site, collection, id));
}

export async function patchDoc(
  site: string,
  collection: string,
  id: string,
  body: unknown,
  mode: "merge" | "replace",
  precondition: string | null,
  who: Identity,
) {
  requireDb();
  checkCollection(collection);
  const rule = await requireWrite(site, collection, who, mode === "merge" ? "patch" : "put");
  checkDoc(body);
  await checkRuleBody(site, collection, rule, body);
  const cap = rule?.max_bytes ?? LIMITS.docBytes;
  if (precondition && Number.isNaN(Date.parse(precondition))) {
    throw new WorldsError("invalid_request", "if-unmodified-since-version must be an ISO timestamp");
  }
  // The precondition is part of the UPDATE, not a SELECT before it: checked separately,
  // two concurrent writers both pass and both write — the exact race the header exists
  // to lose. Both backends store `updated_at` at millisecond precision, which is what
  // survives the JS Date round trip clients echo back.
  // Merge also caps the *result*: a patch that fits can still push the doc past the
  // limit, and unlike a replace the final size isn't knowable before the write.
  const merged = jsonMerge("data", jsonArg("$5"));
  const guard = `AND (${asText("$4")} IS NULL OR ${timestampEq("updated_at", "$4")})`;
  const [row] = mode === "merge"
    ? await sql.unsafe(
        `UPDATE documents SET data = ${merged}, updated_at = ${monotonicNow("updated_at")}
         WHERE site = $1 AND collection = $2 AND id = $3 ${guard}
           AND ${jsonSize(merged)} <= $6
         RETURNING id, data, created_by, created_at, updated_at`,
        [site, collection, id, precondition, jsonParam(body), cap],
      )
    : await sql.unsafe(
        `UPDATE documents SET data = ${jsonArg("$5")}, updated_at = ${monotonicNow("updated_at")}
         WHERE site = $1 AND collection = $2 AND id = $3 ${guard}
         RETURNING id, data, created_by, created_at, updated_at`,
        [site, collection, id, precondition, jsonParam(body)],
      );
  if (!row) await explainFailedPatch(site, collection, id, precondition, rule?.max_bytes);
  const doc = envelope(row as DocRow);
  await emitChange(site, collection, "update", doc);
  return json(doc);
}

// A patch matched no row for one of three reasons; re-read to say which. Always throws.
async function explainFailedPatch(site: string, collection: string, id: string, precondition: string | null, ruleCap: number | undefined): Promise<never> {
  const [cur] = await sql`
    SELECT id, data, created_by, created_at, updated_at FROM documents
    WHERE site = ${site} AND collection = ${collection} AND id = ${id}`;
  if (!cur) throw new WorldsError("not_found", "no such document");
  if (precondition && new Date(cur.updated_at).toISOString() !== precondition) {
    throw new WorldsError("conflict", "document changed since read", undefined, { doc: envelope(cur as DocRow) });
  }
  if (ruleCap !== undefined) throw new WorldsError("invalid_request", `merged document would exceed ${ruleCap} bytes, the limit for "${collection}"`);
  throw new WorldsError("payload_too_large", `merged document would exceed ${LIMITS.docBytes / 1024}KB`);
}

export async function incrementDoc(site: string, collection: string, id: string, body: unknown, who: Identity) {
  requireDb();
  checkCollection(collection);
  const rule = await requireWrite(site, collection, who, "increment");
  const { field, by = 1 } = (body ?? {}) as { field?: string; by?: number };
  // Number.isFinite, not typeof: NaN and Infinity are numbers that postgres rejects
  // mid-statement, which would surface as a 500 rather than a bad request.
  if (!field || typeof field !== "string" || !/^[\w.-]{1,128}$/.test(field) || !Number.isFinite(by)) {
    throw new WorldsError("invalid_request", "expected {field, by?} with a finite number");
  }
  checkIncrementField(collection, rule, field);
  // dot paths drill into nested keys, consistent with list/filter (e.g. "score.total")
  const [row] = await sql.unsafe(
    `UPDATE documents
     SET data = ${jsonIncrement("data", "$4", "$5")}, updated_at = ${monotonicNow("updated_at")}
     WHERE site = $1 AND collection = $2 AND id = $3
     RETURNING id, data, created_by, created_at, updated_at`,
    [site, collection, id, jsonPath(field), by],
  );
  if (!row) throw new WorldsError("not_found", "no such document");
  const doc = envelope(row as DocRow);
  await emitChange(site, collection, "update", doc);
  return json(doc);
}

export async function deleteDoc(site: string, collection: string, id: string, who: Identity) {
  requireDb();
  checkCollection(collection);
  await requireWrite(site, collection, who, "delete");
  const rows = await sql`
    DELETE FROM documents
    WHERE site = ${site} AND collection = ${collection} AND id = ${id}
    RETURNING id`;
  const deleted = rows.length > 0;
  if (deleted) await emitChange(site, collection, "delete", { id });
  return json({ deleted, id });
}

export async function listDocs(site: string, collection: string, params: URLSearchParams, who: Identity) {
  requireDb();
  checkCollection(collection);
  await requireRead(site, collection, who);
  return json(await queryDocs(site, collection, params));
}

export async function listCollections(site: string, who: Identity) {
  requireDb();
  const readable = await readableFilter(site, who);
  const items = (await collectionCounts(site)).filter((r) => readable(r.name));
  return json({ items, next_cursor: null });
}
