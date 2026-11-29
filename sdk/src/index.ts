// worlds.js v1 — the SDK entry point. Built (bundled) into the single served
// /worlds.js artifact via `bun run build:sdk`. Frozen surface; see docs/sdk.md + /llms.txt.
import { WorldsError } from "./error";
import { call, currentSite, HEADERS } from "./http";
import { isOpen, openOrigin, openSiteAnswer, originPending } from "./origin";
import { collection, collections } from "./db";
import { ai } from "./ai";
import { uploads } from "./uploads";
import { ws } from "./channels";
import { notify } from "./notify";
import { connect } from "./connect";
import { room } from "./room";
import { rooms } from "./rooms";
import { actors } from "./actors";
import { doc, docs } from "./doc";
import { idle } from "./idle";
import { id, colorFor, uniqByHandle, esc, countdown } from "./util";
import { toast } from "./toast";
import { mountLeave } from "./leave";

const worlds: any = {
  WorldsError,
  // {name, url} of the site this page is — populated once `worlds.ready` resolves.
  site: { name: null as string | null, url: null as string | null },
  // On the open origin: `{email, handle}` for a visitor who signed in, else null.
  me: async () => ((await openOrigin) ? call("GET", "/api/v1/me").catch(() => null) : call("GET", "/api/v1/me")),
  db: {
    collection,
    collections: () => collections(),
    // Same shape as worlds.db itself, so a cross-world read is the same code with a
    // different prefix — writes on the returned collection reject as read-only.
    site: (name: string) => ({
      collection: (c: string) => collection(c, name),
      collections: () => collections(name),
    }),
  },
  ai,
  uploads,
  ws,
  notify,
  connect,
  room,
  rooms,
  actors,
  doc,
  docs,
  idle,
  // batteries: small building blocks every multiplayer/collab site needs
  id,
  colorFor,
  uniqByHandle,
  esc,
  countdown,
  toast,
};

// Resolve this site's context once; sites can `await worlds.ready`.
worlds.ready = openOrigin
  .then((open) => (open ? openSiteAnswer() : call("GET", "/api/v1/site")))
  .then((s: any) => { worlds.site = s; return s; })
  .catch(() => worlds.site);

// Sign in through the platform, then come back to this page. The open origin only returns
// to a path on itself.
worlds.signIn = (): void => {
  if (originPending()) {
    void openOrigin.then(() => worlds.signIn());
    return;
  }
  const here = new URL(location.href);
  const back = isOpen() ? `${here.pathname}${here.search}${here.hash}` : location.href;
  location.assign(`/auth/login?rd=${encodeURIComponent(back)}`);
};

// End this browser's session. On the open origin the page then reloads as a visitor.
worlds.signOut = async (): Promise<void> => {
  await fetch("/auth/logout", { method: "POST", headers: HEADERS }).catch(() => {});
  if (isOpen() && typeof location.reload === "function") location.reload();
};

// Drop a "back to Worlds" pill on every site (except home/universe) so no world
// is a dead end. Opt out with `window.__worldsNoLeave = true`. Not on the open origin,
// whose visitors have no Worlds to go back to.
worlds.ready.then((s: any) => { if (!isOpen()) mountLeave(s); });

// Visit beacon — feeds the universe's planet sizes. Never throws.
function beacon(): void {
  try {
    const site = currentSite();
    if (navigator.sendBeacon && site && site !== "worlds") {
      navigator.sendBeacon("/api/v1/beacon/visit", new Blob([JSON.stringify({ site })], { type: "application/json" }));
    }
  } catch { /* beacons never break sites */ }
}
void openOrigin.then((open) => { if (!open) beacon(); });

(globalThis as any).worlds = worlds;
