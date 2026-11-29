// Which origin this page is on. The platform origin serves sites behind sign-in, at
// `<site>.<host>` or `/app/<site>/`. The open origin serves public sites to anyone at
// `/sites/<site>/`, with the API at its root. A subdomain site can have a `sites/` folder of
// its own, so the path is only a candidate: the page asks `/api/v1/site`, and only the open
// origin answers with that same `/sites/<site>/` path as the site's URL.

const candidate: string | null = (() => {
  if (typeof location === "undefined") return null;
  return location.pathname.match(/^\/sites\/([^/]+)\//)?.[1] ?? null;
})();

let open: boolean | null = candidate ? null : false;
let answer: unknown = null;

async function probe(name: string): Promise<boolean> {
  try {
    const res = await fetch("/api/v1/site", { headers: { "x-worlds-csrf": "1", "x-worlds-site": name } });
    const s = res.ok ? await res.json() : null;
    open = !!s && typeof s.url === "string" && new URL(s.url, location.href).pathname === `/sites/${name}/`;
    if (open) answer = s;
  } catch {
    open = false;
  }
  return open;
}

// Resolves once the origin is known; at once for any page outside `/sites/<site>/`.
export const openOrigin: Promise<boolean> = candidate ? probe(candidate) : Promise.resolve(false);

export const originPending = (): boolean => open === null;
export const isOpen = (): boolean => open === true;

// The site named by the path, unless the page turned out to be on the platform origin.
export const openSiteName = (): string | null => (open === false ? null : candidate);

// The open origin's `/api/v1/site` answer, which the probe already fetched.
export const openSiteAnswer = (): unknown => answer;
