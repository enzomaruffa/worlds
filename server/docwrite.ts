import { sql, emitChange } from "./db";
import { LIMITS } from "./config";
import { WorldsError } from "./errors";
import { asText, jsonArg, jsonMerge, jsonParam, jsonSize, monotonicNow, timestampEq } from "./dialect";
import { checkRefs, checkValue, type Ref } from "./docschema";
import type { CollectionRule } from "./policies";
import { envelope, type DocRow } from "./dbquery";

// Writing collections: the body checks and the writes, with no access checks. Each origin
// decides who may write and passes the rule it found and the author to record. A leaf:
// the open origin writes through it, so it must never import anything that reads an
// identity.

// An id a client picks when it creates a document with PUT.
export const DOC_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;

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

function hasMarkup(value: unknown): boolean {
  if (typeof value === "string") return /[<>]/.test(value);
  if (typeof value === "object" && value !== null) return Object.values(value).some(hasMarkup);
  return false;
}

// `body` is the whole document on create and put, and the patch on a merge: every key
// it carries is checked, and with `fields` declared no other key may appear.
export async function checkRuleBody(site: string, collection: string, rule: CollectionRule | null, body: object): Promise<void> {
  if (!rule) return;
  if (rule.max_bytes !== undefined && Buffer.byteLength(JSON.stringify(body)) > rule.max_bytes) {
    throw new WorldsError("invalid_request", `document exceeds ${rule.max_bytes} bytes, the limit for "${collection}"`);
  }
  if (!rule.fields) return;
  const refs: Ref[] = [];
  for (const [name, value] of Object.entries(body)) {
    const field = Object.hasOwn(rule.fields, name) ? rule.fields[name] : undefined;
    if (!field) throw new WorldsError("invalid_request", `"${collection}" has no field "${name}"`);
    const { violation, refs: found } = checkValue(`collection "${collection}"`, name, value, field);
    if (violation) throw new WorldsError("invalid_request", violation.message);
    if (field.plainText && hasMarkup(value)) throw new WorldsError("invalid_request", `field "${name}" must be plain text, without < or >`);
    refs.push(...found);
  }
  if (refs.length) {
    const violation = await checkRefs(site, refs);
    if (violation) throw new WorldsError("invalid_request", violation.message);
  }
}

export function checkIncrementField(collection: string, rule: CollectionRule | null, field: string): void {
  if (rule?.fields && !Object.hasOwn(rule.fields, field.split(".")[0]!)) {
    throw new WorldsError("invalid_request", `"${collection}" has no field "${field}"`);
  }
}

function checkPrecondition(precondition: string | null): void {
  if (precondition && Number.isNaN(Date.parse(precondition))) {
    throw new WorldsError("invalid_request", "if-unmodified-since-version must be an ISO timestamp");
  }
}

async function insertRow(site: string, collection: string, id: string, body: object, author: string, onConflict: string): Promise<DocRow | undefined> {
  const [row] = await sql.unsafe(
    `INSERT INTO documents (site, collection, id, data, created_by)
     VALUES ($1, $2, $3, ${jsonArg("$4")}, $5) ${onConflict}
     RETURNING id, data, created_by, created_at, updated_at`,
    [site, collection, id, jsonParam(body), author],
  );
  return row as DocRow | undefined;
}

export async function insertDoc(site: string, collection: string, rule: CollectionRule | null, body: unknown, author: string): Promise<DocRow> {
  checkDoc(body);
  await checkRuleBody(site, collection, rule, body);
  await checkQuotas(site, collection, rule?.max_docs);
  const id = `doc_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const doc = envelope((await insertRow(site, collection, id, body, author, ""))!);
  await emitChange(site, collection, "create", doc);
  return doc;
}

const GUARD = `AND (${asText("$4")} IS NULL OR ${timestampEq("updated_at", "$4")})`;

export async function mergeDoc(site: string, collection: string, id: string, body: unknown, precondition: string | null, rule: CollectionRule | null): Promise<DocRow> {
  checkDoc(body);
  await checkRuleBody(site, collection, rule, body);
  const cap = rule?.max_bytes ?? LIMITS.docBytes;
  checkPrecondition(precondition);
  // The precondition is part of the UPDATE, not a SELECT before it: checked separately,
  // two concurrent writers both pass and both write — the exact race the header exists
  // to lose. Both backends store `updated_at` at millisecond precision, which is what
  // survives the JS Date round trip clients echo back.
  // Merge also caps the *result*: a patch that fits can still push the doc past the
  // limit, and unlike a replace the final size isn't knowable before the write.
  const merged = jsonMerge("data", jsonArg("$5"));
  const [row] = await sql.unsafe(
    `UPDATE documents SET data = ${merged}, updated_at = ${monotonicNow("updated_at")}
     WHERE site = $1 AND collection = $2 AND id = $3 ${GUARD}
       AND ${jsonSize(merged)} <= $6
     RETURNING id, data, created_by, created_at, updated_at`,
    [site, collection, id, precondition, jsonParam(body), cap],
  );
  if (!row) await explainFailedPatch(site, collection, id, precondition, rule?.max_bytes);
  const doc = envelope(row as DocRow);
  await emitChange(site, collection, "update", doc);
  return doc;
}

// Replaces the document, or creates it under `id` when there is none and no precondition
// was given. `createOnly` refuses to replace one that exists. Insert-or-nothing then
// update, retried, so two writers racing on a new id both land without an error.
export async function putDoc(
  site: string,
  collection: string,
  id: string,
  body: unknown,
  precondition: string | null,
  rule: CollectionRule | null,
  author: string,
  createOnly = false,
): Promise<DocRow> {
  checkDoc(body);
  await checkRuleBody(site, collection, rule, body);
  checkPrecondition(precondition);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!createOnly) {
      const [row] = await sql.unsafe(
        `UPDATE documents SET data = ${jsonArg("$5")}, updated_at = ${monotonicNow("updated_at")}
         WHERE site = $1 AND collection = $2 AND id = $3 ${GUARD}
         RETURNING id, data, created_by, created_at, updated_at`,
        [site, collection, id, precondition, jsonParam(body)],
      );
      if (row) {
        const doc = envelope(row as DocRow);
        await emitChange(site, collection, "update", doc);
        return doc;
      }
      if (precondition) await explainFailedPatch(site, collection, id, precondition, rule?.max_bytes);
    }
    if (!DOC_ID.test(id)) {
      throw new WorldsError("invalid_request", "a new document id is 1-128 letters, digits, _ . : or -, starting with a letter, digit or _");
    }
    await checkQuotas(site, collection, rule?.max_docs);
    const row = await insertRow(site, collection, id, body, author, "ON CONFLICT (site, collection, id) DO NOTHING");
    if (row) {
      const doc = envelope(row);
      await emitChange(site, collection, "create", doc);
      return doc;
    }
    if (createOnly) throw new WorldsError("forbidden", `documents in "${collection}" can't be replaced`);
  }
  throw new WorldsError("conflict", "document changed while writing, retry");
}

export async function removeDoc(site: string, collection: string, id: string): Promise<{ deleted: boolean; id: string }> {
  const rows = await sql`
    DELETE FROM documents
    WHERE site = ${site} AND collection = ${collection} AND id = ${id}
    RETURNING id`;
  const deleted = rows.length > 0;
  if (deleted) await emitChange(site, collection, "delete", { id });
  return { deleted, id };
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
