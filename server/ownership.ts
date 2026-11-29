import { config } from "./config";
import { WorldsError } from "./errors";
import { SNAPSHOT_EMAIL } from "./auth";
import type { Identity } from "./identity";
import type { SiteRow } from "./sites";

// A site belongs to an email, never a handle: two domains can share a local part.
export function ownerEmail(who: Identity): string {
  return who.email.toLowerCase();
}

// The screenshot browser signs in to look at sites, so it may never change one.
export function requireDeployer(who: Identity): void {
  const email = ownerEmail(who);
  if (email === SNAPSHOT_EMAIL || (config.deployers.length > 0 && !config.deployers.includes(email))) {
    throw new WorldsError("forbidden", "not allowed to deploy on this instance");
  }
}

export function requireSiteOwner(site: SiteRow, who: Identity, action: "update" | "delete"): void {
  if (!site.owner_email) {
    throw new WorldsError("forbidden", `"${site.name}" has no owner email — WORLDS_OWNER_BACKFILL (handle:email) assigns one`);
  }
  if (site.owner_email !== ownerEmail(who)) {
    throw new WorldsError("forbidden", `"${site.name}" is owned by @${site.creator} — only the owner can ${action} it`);
  }
}

export function isContributor(site: SiteRow, who: Identity): boolean {
  const email = ownerEmail(who);
  return site.owner_email === email || (site.contributor_emails ?? []).includes(email);
}
