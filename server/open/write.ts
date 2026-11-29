import { LIMITS } from "../config";
import { WorldsError, json, jsonError } from "../errors";
import { collectionRule, sitePolicies } from "../policies";
import { insertDoc, mergeDoc, putDoc, removeDoc } from "../docwrite";
import { allowTokenWrite } from "../ratelimit";
import { verifyToken, type WriterOp } from "../tokenstore";
import { openSite } from "./site";
import { redactDocs } from "./redact";

// Writes from a machine holding a writer token, into exactly the site, collections and
// ops the token names, and only where the collection's rule lets tokens write. The token
// is the whole credential: a bad one is 401 so a client can tell, and every refusal of a
// good one is the constant 404.

const BEARER = /^Bearer\s+(wt_\S*)\s*$/i;
const OPS: Record<string, WriterOp> = { POST: "create", PUT: "upsert", PATCH: "patch", DELETE: "delete" };
const BODY_BYTES = LIMITS.docBytes + 4096;

function ok(body: unknown): Response {
  return json(body, { headers: { "cache-control": "no-store" } });
}

// Counted as it streams, so a body without a Content-Length is held to the same cap.
async function readBody(req: Request): Promise<unknown> {
  if (Number(req.headers.get("content-length") ?? 0) > BODY_BYTES) throw new WorldsError("payload_too_large", "request body too large");
  if (!req.body) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body) {
    size += chunk.byteLength;
    if (size > BODY_BYTES) throw new WorldsError("payload_too_large", "request body too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

export async function serveOpenWrite(req: Request, url: URL): Promise<Response | null> {
  const op = OPS[req.method];
  if (!op || !url.pathname.startsWith("/api/v1/db/") || url.searchParams.has("site")) return null;
  const p = url.pathname.split("/").filter(Boolean).slice(2);
  if (p.length !== (op === "create" ? 2 : 3)) return null;
  const [, collection, id] = p as [string, string, string];

  const token = await verifyToken(BEARER.exec(req.headers.get("authorization") ?? "")?.[1] ?? "");
  if (token?.kind !== "writer") return jsonError(new WorldsError("unauthorized", "invalid, expired or revoked writer token"));
  try {
    allowTokenWrite(token.id);
  } catch (e) {
    return jsonError(e as WorldsError);
  }

  if (!token.site || token.site !== req.headers.get("x-worlds-site")) return null;
  if (!token.collections.includes(collection) || !token.ops.includes(op)) return null;
  const site = await openSite(token.site);
  if (!site) return null;
  const rule = collectionRule(await sitePolicies(site.name), collection);
  if (!rule || (rule.write !== "token" && rule.write !== "anonymous")) return null;
  if (rule.create_only && (op === "patch" || op === "delete")) return null;

  const author = `token:${token.id}`;
  const precondition = req.headers.get("if-unmodified-since-version");
  try {
    if (op === "delete") return ok(await removeDoc(site.name, collection, id));
    const body = await readBody(req);
    const doc = op === "create"
      ? await insertDoc(site.name, collection, rule, body, author)
      : op === "upsert"
        ? await putDoc(site.name, collection, id, body, precondition, rule, author, rule.create_only === true)
        : await mergeDoc(site.name, collection, id, body, precondition, rule);
    const [shown] = await redactDocs([doc], rule);
    return ok(shown);
  } catch (e) {
    if (!(e instanceof WorldsError) || e.code === "forbidden") throw e;
    if (e.extra?.doc) e.extra.doc = (await redactDocs([e.extra.doc], rule))[0];
    return jsonError(e);
  }
}
