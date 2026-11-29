import { sql, requireDb, emitChange } from "./db";
import { WorldsError, json } from "./errors";
import type { Identity } from "./identity";
import { jsonIncrement, jsonPath, monotonicNow } from "./dialect";
import { readableFilter, requireRead, requireWrite } from "./rules";
import { checkCollection, collectionCounts, envelope, queryDocs, readDoc, type DocRow } from "./dbquery";
import { checkIncrementField, insertDoc, mergeDoc, putDoc, removeDoc } from "./docwrite";

export { clampLimit, COLLECTION } from "./dbquery";

export async function createDoc(site: string, collection: string, body: unknown, who: Identity) {
  requireDb();
  checkCollection(collection);
  const rule = await requireWrite(site, collection, who, "create");
  return json(await insertDoc(site, collection, rule, body, who.handle));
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
  return json(mode === "merge"
    ? await mergeDoc(site, collection, id, body, precondition, rule)
    : await putDoc(site, collection, id, body, precondition, rule, who.handle));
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
  return json(await removeDoc(site, collection, id));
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
