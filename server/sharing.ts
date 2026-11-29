import { config, RESERVED_SITES } from "./config";
import { sql, requireDb } from "./db";
import { WorldsError, json } from "./errors";
import { requireOwnerToken } from "./identity";
import { requireSiteOwner } from "./ownership";
import { getViewableSiteOr404, publishSiteDoc, unpublishSiteDoc } from "./sites";
import { accessChanged, VISIBILITIES, type Visibility } from "./access";
import { LAST_EVENT_SEQ } from "./dialect";

// The owner's controls over who may view a site. Bearer-only: a site page shares the
// platform origin and the viewer's cookie, so it must never be able to widen its own audience.

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalEmail(raw: unknown): string {
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (email.length > 254 || !EMAIL.test(email)) throw new WorldsError("invalid_request", "email must be an email address");
  return email;
}

async function accessOf(site: string, visibility: Visibility) {
  const rows = await sql`SELECT email FROM site_shares WHERE site = ${site} ORDER BY email`;
  return { visibility, shares: rows.map((r: { email: string }) => r.email) };
}

export async function setVisibility(site: string, from: Visibility, to: Visibility): Promise<void> {
  // One statement, so the open origin never sees the site public with an older exposure.
  if (to === "public") await sql.unsafe(`UPDATE sites SET visibility = 'public', exposed_from_seq = ${LAST_EVENT_SEQ} WHERE name = $1`, [site]);
  else await sql`UPDATE sites SET visibility = ${to} WHERE name = ${site}`;
  await accessChanged(site);
  if (to === "restricted") await unpublishSiteDoc(site);
  else if (from === "restricted") await publishSiteDoc(site, true);
}

// /api/v1/admin/sites/<name>/{access|visibility|shares[/<email>]}
export async function handleAdminSites(req: Request, rest: string[]): Promise<Response> {
  const who = requireOwnerToken(req);
  requireDb();
  const [name, action, arg] = rest;
  if (!name || !action) throw new WorldsError("not_found", `no such endpoint: ${req.method} /api/v1/admin/sites/${rest.join("/")}`);
  if (RESERVED_SITES.has(name)) throw new WorldsError("reserved_name", `"${name}" is reserved and always visible to members`);
  const site = await getViewableSiteOr404(who, name);
  requireSiteOwner(site, who, "update");

  if (action === "access" && rest.length === 2 && req.method === "GET") return json(await accessOf(name, site.visibility));

  if (action === "visibility" && rest.length === 2 && req.method === "PUT") {
    const body = (await req.json().catch(() => null)) as { visibility?: unknown } | null;
    const to = body?.visibility;
    if (typeof to !== "string" || !(VISIBILITIES as readonly string[]).includes(to)) {
      throw new WorldsError("invalid_request", `visibility must be one of ${VISIBILITIES.join(", ")}`);
    }
    if (to === "public" && !config.publicSites) {
      throw new WorldsError("forbidden", "public sites are off on this instance (WORLDS_PUBLIC_SITES=off)");
    }
    if (to === "public" && !config.openSites.includes(name)) {
      throw new WorldsError("forbidden", `"${name}" is not in WORLDS_OPEN_SITES, so it cannot be public`);
    }
    if (to !== site.visibility) await setVisibility(name, site.visibility, to as Visibility);
    return json(await accessOf(name, to as Visibility));
  }

  if (action === "shares" && rest.length === 2 && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { email?: unknown } | null;
    const email = normalEmail(body?.email);
    await sql`INSERT INTO site_shares (site, email) VALUES (${name}, ${email}) ON CONFLICT (site, email) DO NOTHING`;
    await accessChanged(name);
    return json(await accessOf(name, site.visibility));
  }

  if (action === "shares" && rest.length === 3 && req.method === "DELETE") {
    let raw: string;
    try {
      raw = decodeURIComponent(arg!);
    } catch {
      throw new WorldsError("invalid_request", "email must be an email address");
    }
    const email = normalEmail(raw);
    await sql`DELETE FROM site_shares WHERE site = ${name} AND email = ${email}`;
    await accessChanged(name);
    return json(await accessOf(name, site.visibility));
  }

  throw new WorldsError("not_found", `no such endpoint: ${req.method} /api/v1/admin/sites/${rest.join("/")}`);
}
