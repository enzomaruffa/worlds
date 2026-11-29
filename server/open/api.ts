import { WorldsError, json, jsonError } from "../errors";
import { collectionRule, sitePolicies } from "../policies";
import { COLLECTION, collectionCounts, queryDocs, readDoc } from "../dbquery";
import { openSite, openSiteUrl } from "./site";
import { redactDocs } from "./redact";
import { openIdentity, openReadable, openSessionFrom } from "./auth";

// The read-only API for a public site's own page. The page names itself with
// `x-worlds-site`; anything else it could name, a `?site=` included, gets the 404.

function ok(body: unknown): Response {
  return json(body, { headers: { "cache-control": "no-store" } });
}

export async function serveOpenApi(req: Request, url: URL): Promise<Response | null> {
  if (req.method !== "GET" || !url.pathname.startsWith("/api/v1/") || url.searchParams.has("site")) return null;
  const site = await openSite(req.headers.get("x-worlds-site") ?? "");
  if (!site) return null;
  const p = url.pathname.split("/").filter(Boolean).slice(2);
  const session = openSessionFrom(req);

  if (p.length === 1 && p[0] === "site") return ok({ name: site.name, url: openSiteUrl(site.name), status: site.status });
  if (p.length === 1 && p[0] === "me") return ok(session && (await openIdentity(session)));
  if (p[0] !== "db" || p.length > 3) return null;

  const policies = await sitePolicies(site.name);
  if (p.length === 1) {
    const items = (await collectionCounts(site.name)).filter((c) => openReadable(collectionRule(policies, c.name), session));
    return ok({ items, next_cursor: null });
  }
  const collection = p[1]!;
  const rule = collectionRule(policies, collection);
  if (!COLLECTION.test(collection) || !openReadable(rule, session)) return null;
  try {
    if (p.length === 2) {
      const page = await queryDocs(site.name, collection, url.searchParams);
      return ok({ items: await redactDocs(page.items, rule), next_cursor: page.next_cursor });
    }
    const [doc] = await redactDocs([await readDoc(site.name, collection, p[2]!)], rule);
    return ok(doc);
  } catch (e) {
    // A malformed filter, sort or cursor on a public collection says what is wrong with it.
    if (e instanceof WorldsError && e.code === "invalid_request") return jsonError(e);
    throw e;
  }
}
