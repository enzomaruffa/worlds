import { sql, requireDb } from "./db";
import { json, WorldsError } from "./errors";
import { listSites, publicSite, type SiteRow } from "./sites";
import { resolveHandle, resolveProfile, overlayCreators } from "./profile";
import { hoursAgo, jsonArrayHas } from "./dialect";
import { viewableSql, viewerParam } from "./access";
import type { Identity } from "./identity";

// Layout: embedding-derived [x,y,z] when the post-deploy worker has set it (so
// similar sites cluster), else a deterministic name-hash placeholder on a disc.
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const BIOMES = ["lush", "desert", "ice", "volcanic", "archipelago"] as const;

export function universeEntry(s: SiteRow) {
  const h = hash(s.name);
  const angle = (h % 6283) / 1000;
  const radius = 0.25 + ((h >> 8) % 700) / 1000;
  const pos =
    s.embed_pos && s.embed_pos.length === 3
      ? s.embed_pos
      : [Math.cos(angle) * radius, (((h >> 16) % 200) - 100) / 500, Math.sin(angle) * radius];
  return {
    ...publicSite(s),
    universe: {
      seed: h,
      pos,
      biome: BIOMES[h % BIOMES.length],
      palette: null as string[] | null,
    },
  };
}

export async function universe(who: Identity | null): Promise<Response> {
  requireDb();
  const sites = await listSites({ viewer: who, limit: 100 });
  const items = sites.map(universeEntry);
  await overlayCreators(items);
  return json({ items, next_cursor: null }, { headers: { "cache-control": "private, max-age=30" } });
}

export async function creator(who: Identity | null, handle: string): Promise<Response> {
  requireDb();
  const res = await resolveHandle(handle);
  if (!res) throw new WorldsError("not_found", `no creator "${handle}"`);
  const sites = (await sql.unsafe(
    `SELECT * FROM sites
     WHERE (creator = $1 OR ${jsonArrayHas("contributors", "$1")}) AND ${viewableSql(who, 2)}
     ORDER BY updated_at DESC`,
    [res.canonical, viewerParam(who)],
  )) as SiteRow[];
  if (!res.profile && !sites.length) throw new WorldsError("not_found", `no creator "${handle}"`);
  const [d] = await sql.unsafe(
    `SELECT count(*) AS n FROM deploys
     WHERE by_handle = $1 AND at > ${hoursAgo(90 * 24)}
       AND site IN (SELECT name FROM sites WHERE ${viewableSql(who, 2)})`,
    [res.canonical, viewerParam(who)],
  );
  const prof = await resolveProfile(res.canonical, res.canonical);
  const items = sites.map(publicSite);
  await overlayCreators(items);
  return json({
    handle: res.handle,
    redirect_to: res.redirect_to,
    name: prof.name,
    avatar_url: prof.avatar_url,
    sites: items,
    deploys_90d: Number(d?.n ?? 0),
  });
}
