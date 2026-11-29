import { createHmac } from "node:crypto";
import { config, LIMITS } from "../config";
import { WorldsError, json, jsonError } from "../errors";
import { collectionRule, sitePolicies, type CollectionRule } from "../policies";
import { COLLECTION } from "../dbquery";
import { checkRuleBody, insertDoc } from "../docwrite";
import { reserveHourly } from "../ratelimit";
import { openSite } from "./site";
import { redactDocs } from "./redact";
import { readJsonBody } from "./body";
import { openSessionFrom, sentFromThisOrigin, type OpenSession } from "./auth";
import { turnstileConfigured, turnstilePasses } from "./turnstile";

// Creates from a visitor's own browser, with no token: into a public site's collections
// whose rule says `write: "anonymous"`, or `write: "signed-in"` for a visitor signed in on
// this origin. Nothing else is ever changed this way. Each create counts against the
// collection's per-address cap, the per-address cap across all sites and the site's cap.
// A request this origin would not serve at all gets the constant 404.

const BODY_SLACK_BYTES = 1024;
const MARKUP = /[<>]/;

let authorKey: Buffer | null = null;
let addressKey: Buffer | null = null;
const derive = (label: string) => createHmac("sha256", config.sessionSecret).update(label).digest();

// Stable for one visitor for one UTC day, so an owner can spot a flood, and never
// reversible to the address.
function anonAuthor(ip: string): string {
  authorKey ??= derive("worlds/open/v1/anon-author");
  const day = new Date().toISOString().slice(0, 10);
  return `anon:${createHmac("sha256", authorKey).update(`${ip}\n${day}`).digest("hex").slice(0, 16)}`;
}

// Rate windows are keyed by this, so not even memory holds the address.
function addressTag(ip: string): string {
  addressKey ??= derive("worlds/open/v1/visitor-address");
  return createHmac("sha256", addressKey).update(ip).digest("hex").slice(0, 32);
}

// The handle the private origin records for the same person.
const canonical = (s: OpenSession) => s.email.split("@")[0]!.toLowerCase();

// Every string is plain text unless its field says `plainText: false`, and the rule's
// size and count caps fall back to the visitor defaults.
function visitorRule(rule: CollectionRule): CollectionRule {
  const fields = rule.fields
    ? Object.fromEntries(Object.entries(rule.fields).map(([name, f]) => [name, { ...f, plainText: f.plainText ?? true }]))
    : undefined;
  return { ...rule, fields, max_docs: rule.max_docs ?? LIMITS.anonMaxDocs, max_bytes: rule.max_bytes ?? LIMITS.anonDocBytes };
}

// A collection without `fields` takes any object within these bounds, keys included.
function checkUndeclared(collection: string, doc: object): void {
  let keys = 0;
  const walk = (value: unknown, depth: number): void => {
    if (typeof value === "string" && MARKUP.test(value)) {
      throw new WorldsError("invalid_request", `strings in "${collection}" must be plain text, without < or >`);
    }
    if (typeof value !== "object" || value === null) return;
    if (depth > LIMITS.anonDepth) throw new WorldsError("invalid_request", `documents in "${collection}" nest at most ${LIMITS.anonDepth} levels`);
    for (const [k, child] of Object.entries(value)) {
      if (!Array.isArray(value)) {
        if (++keys > LIMITS.anonKeys) throw new WorldsError("invalid_request", `documents in "${collection}" have at most ${LIMITS.anonKeys} keys`);
        if (MARKUP.test(k)) throw new WorldsError("invalid_request", `keys in "${collection}" must be plain text, without < or >`);
      }
      walk(child, depth + 1);
    }
  };
  walk(doc, 1);
}

const mediaType = (req: Request) => (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();

function ok(body: unknown): Response {
  return json(body, { headers: { "cache-control": "no-store" } });
}

export async function serveVisitorWrite(req: Request, creates: boolean, collection: string, peer: string): Promise<Response | null> {
  const site = await openSite(req.headers.get("x-worlds-site") ?? "");
  if (!site || !COLLECTION.test(collection)) return null;
  const rule = collectionRule(await sitePolicies(site.name), collection);
  if (!rule || (rule.write !== "anonymous" && rule.write !== "signed-in")) return null;
  if (!sentFromThisOrigin(req)) return null;
  if (!creates) return jsonError(new WorldsError("forbidden", `visitors can only create documents in "${collection}"`));
  if (mediaType(req) !== "application/json") return null;

  const session = openSessionFrom(req);
  if (rule.write === "signed-in" && !session) return jsonError(new WorldsError("unauthorized", `sign in to write to "${collection}"`));
  const effective = visitorRule(rule);
  const cap = effective.max_bytes! + BODY_SLACK_BYTES;
  if (Number(req.headers.get("content-length") ?? 0) > cap) return jsonError(new WorldsError("payload_too_large", "request body too large"));
  if (rule.turnstile && !turnstileConfigured()) return jsonError(new WorldsError("maintenance", `"${collection}" needs a challenge this server can't check`));
  const challenge = req.headers.get("cf-turnstile-response");
  if (rule.turnstile && !challenge) return jsonError(new WorldsError("forbidden", `writes to "${collection}" need a Turnstile challenge`));

  const ip = req.headers.get("cf-connecting-ip") || peer;
  const tag = addressTag(ip);
  let release: () => void;
  try {
    release = reserveHourly([
      { key: `site:${site.name}`, max: LIMITS.anonWritesPerSitePerHour, message: "this site has taken all the visitor writes it can this hour" },
      { key: `ip:${tag}`, max: LIMITS.anonWritesPerIpPerHour, message: "too many writes from your address this hour" },
      {
        key: `col:${site.name}/${collection}/${tag}`,
        max: rule.per_ip_per_hour ?? LIMITS.anonWritesPerCollectionPerIpPerHour,
        message: `too many writes to "${collection}" from your address this hour`,
      },
    ]);
  } catch (e) {
    return jsonError(e as WorldsError);
  }

  // A create that doesn't happen gives its reservation back, except after a challenge
  // was sent to Cloudflare: each of those costs a call out.
  let keep = false;
  try {
    const body = await readJsonBody(req, cap);
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new WorldsError("invalid_request", "document must be a JSON object");
    if (!effective.fields) checkUndeclared(collection, body);
    await checkRuleBody(site.name, collection, effective, body);
    if (rule.turnstile) {
      keep = true;
      if (!(await turnstilePasses(challenge!))) throw new WorldsError("forbidden", "the Turnstile challenge didn't pass, try again");
    }
    const doc = await insertDoc(site.name, collection, effective, body, session ? canonical(session) : anonAuthor(ip));
    keep = true;
    const [shown] = await redactDocs([doc], rule);
    return ok(shown);
  } catch (e) {
    if (!(e instanceof WorldsError)) throw e;
    return jsonError(e);
  } finally {
    if (!keep) release();
  }
}
