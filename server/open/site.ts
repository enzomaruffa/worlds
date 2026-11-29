import { config, RESERVED_SITES, SITE_NAME } from "../config";
import { sql, dbReady } from "../db";

export interface OpenSite {
  name: string;
  status: string;
  spaFallback: boolean;
  exposedFromSeq: number | null; // events up to this seq were written before the open origin could read them
}

// Read on every request, so a site that stops being public stops being served at once.
export async function openSite(name: string): Promise<OpenSite | null> {
  if (!SITE_NAME.test(name) || RESERVED_SITES.has(name) || !config.openSites.includes(name) || !dbReady()) return null;
  const [row] = await sql`SELECT visibility, status, spa_fallback, exposed_from_seq FROM sites WHERE name = ${name}`;
  if (row?.visibility !== "public") return null;
  return {
    name,
    status: String(row.status),
    spaFallback: !!row.spa_fallback,
    exposedFromSeq: row.exposed_from_seq === null || row.exposed_from_seq === undefined ? null : Number(row.exposed_from_seq),
  };
}

export function openSiteUrl(name: string): string {
  return `${config.openOrigin}/sites/${name}/`;
}
