import { sql, dbReady } from "./db";
import { RESERVED_SITES, SITE_NAME } from "./config";
import { WorldsError } from "./errors";
import { SNAPSHOT_EMAIL } from "./auth";
import { jsonArrayHas } from "./dialect";
import type { Identity } from "./identity";
import { openAccessChanged } from "./open/ws";

// Who may see a site. Every surface that names, serves, lists or streams a site asks
// canView, and a site someone cannot view answers like a site that does not exist.
// A name with no deployed site is viewable by no one until its owner deploys it.
//
//   members     anyone signed in
//   restricted  the owner, the contributors, and the emails it is shared with
//   public      like members here; WORLDS_OPEN_SITES decides which sites may use it

export const VISIBILITIES = ["members", "restricted", "public"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

interface Access {
  visibility: Visibility;
  emails: Set<string>; // owner, contributors and shares
}

const CACHE_MS = 5_000;
const cache = new Map<string, { at: number; access: Promise<Access | null> }>();

function parseList(raw: unknown): string[] {
  const v = typeof raw === "string" ? JSON.parse(raw) : raw;
  return Array.isArray(v) ? (v as string[]) : [];
}

async function loadAccess(site: string): Promise<Access | null> {
  const [row] = await sql`SELECT visibility, owner_email, contributor_emails FROM sites WHERE name = ${site}`;
  if (!row) return null;
  const emails = new Set(parseList(row.contributor_emails));
  if (row.owner_email) emails.add(row.owner_email as string);
  if (row.visibility === "restricted") {
    for (const s of await sql`SELECT email FROM site_shares WHERE site = ${site}`) emails.add(s.email as string);
  }
  return { visibility: row.visibility as Visibility, emails };
}

// Callers share the read in flight, so checks started in order finish in order: a
// socket's frames each wait on one and must not overtake each other.
function accessOf(site: string): Promise<Access | null> {
  const hit = cache.get(site);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.access;
  const entry = { at: Date.now(), access: loadAccess(site) };
  cache.set(site, entry);
  entry.access.catch(() => {
    if (cache.get(site) === entry) cache.delete(site);
  });
  return entry.access;
}

const isSnapshot = (who: Identity): boolean => who.email.toLowerCase() === SNAPSHOT_EMAIL;

// `who` is null for a request that carries no identity at all, which only gateway mode lets through.
export async function canView(who: Identity | null, site: string): Promise<boolean> {
  if (!SITE_NAME.test(site)) return false;
  // The screenshot browser runs the captured site's own JS: that site, plus the platform registry.
  if (who && isSnapshot(who)) return site === who.snapshot || site === "home";
  if (RESERVED_SITES.has(site)) return true;
  if (!dbReady()) return false;
  const access = await accessOf(site);
  if (!access) return false;
  if (access.visibility !== "restricted") return true;
  return !!who && access.emails.has(who.email.toLowerCase());
}

export function siteHidden(site: string): WorldsError {
  return new WorldsError("not_found", `no site named "${site}"`);
}

export async function requireView(who: Identity | null, site: string): Promise<void> {
  if (!(await canView(who, site))) throw siteHidden(site);
}

// No site can carry this name, so a read against it answers exactly what a missing site answers.
const NO_SITE = "-";

export async function readableSite(who: Identity, site: string): Promise<string> {
  return (await canView(who, site)) ? site : NO_SITE;
}

// The rows of `sites` this identity may see, as a WHERE fragment over parameter `$<n>`,
// which the caller binds to viewerParam(who).
export function viewableSql(who: Identity | null, n: number): string {
  const p = `$${n}`;
  if (who && isSnapshot(who)) return `sites.name = ${p}`;
  return `(sites.visibility <> 'restricted' OR sites.owner_email = ${p} OR ${jsonArrayHas("sites.contributor_emails", p)}
    OR EXISTS (SELECT 1 FROM site_shares WHERE site_shares.site = sites.name AND site_shares.email = ${p}))`;
}

export function viewerParam(who: Identity | null): string {
  if (!who) return "";
  return isSnapshot(who) ? (who.snapshot ?? "") : who.email.toLowerCase();
}

type AccessListener = (site: string) => Promise<void> | void;
const listeners = new Set<AccessListener>();

export function onAccessChange(fn: AccessListener): void {
  listeners.add(fn);
}

// After any change to who may view `site`: a new site, a visibility flip, a share added
// or removed, a delete. Live connections that lost access are dropped by the listeners.
export async function accessChanged(site: string): Promise<void> {
  cache.delete(site);
  for (const fn of listeners) await fn(site);
  await openAccessChanged(site);
}
