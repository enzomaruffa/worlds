import type { ServerWebSocket } from "bun";
import { onChange, replaySince, type ChangeEvent } from "../db";
import { collectionRule, sitePolicies } from "../policies";
import { COLLECTION } from "../dbquery";
import { openSite } from "./site";
import { redactDocs } from "./redact";
import { openReadable, openSessionFrom, type OpenSession } from "./auth";

// The open origin's socket: live updates for a public site's `read: "public"`
// collections, plus its `read: "signed-in"` ones for a signed-in visitor, and nothing
// else. It answers `sub`/`unsub` of `kind: "db"` for the socket's own site; every other
// frame gets `not_found`.

export interface OpenSocketData {
  origin: "open";
  site: string;
  ip: string;
  session: OpenSession | null;
  subs: Map<string, string>; // sub id -> collection
}

type WS = ServerWebSocket<OpenSocketData>;

export interface OpenSocketHost {
  upgrade(data: OpenSocketData): boolean;
  peer: string; // the connecting address, as the server sees it
}

const MAX_SOCKETS_PER_IP = 20;
const MAX_SUBS_PER_SOCKET = 100;
const MAX_FRAME_BYTES = 4096;

const sockets = new Set<WS>();
const socketsPerIp = new Map<string, number>();
const subscribers = new Map<string, Map<WS, string>>(); // "<site>/<collection>" -> ws -> sub id

const scope = (site: string, collection: string) => `${site}/${collection}`;

// Behind the tunnel every connection comes from the tunnel itself; Cloudflare names the visitor.
function clientIp(req: Request, peer: string): string {
  return req.headers.get("cf-connecting-ip") || peer;
}

// GET /api/v1/socket. A browser socket can't set headers, so the SDK names its site in `?site=`.
export async function upgradeOpenSocket(req: Request, url: URL, host: OpenSocketHost): Promise<boolean> {
  if (req.method !== "GET" || url.pathname !== "/api/v1/socket") return false;
  const named = [url.searchParams.get("site"), req.headers.get("x-worlds-site")].filter((n): n is string => !!n);
  const site = named[0];
  if (!site || named.some((n) => n !== site) || !(await openSite(site))) return false;
  const ip = clientIp(req, host.peer);
  const held = socketsPerIp.get(ip) ?? 0;
  if (held >= MAX_SOCKETS_PER_IP) return false;
  if (!host.upgrade({ origin: "open", site, ip, session: openSessionFrom(req), subs: new Map() })) return false;
  socketsPerIp.set(ip, held + 1);
  return true;
}

function refuse(ws: WS, id: string | undefined): void {
  ws.send(JSON.stringify({ op: "error", id, error: { code: "not_found", message: "not found" } }));
}

function dropSub(ws: WS, id: string): void {
  const collection = ws.data.subs.get(id);
  if (collection === undefined) return;
  ws.data.subs.delete(id);
  const key = scope(ws.data.site, collection);
  const inner = subscribers.get(key);
  inner?.delete(ws);
  if (inner && inner.size === 0) subscribers.delete(key);
}

async function subscribe(ws: WS, id: string, frame: Record<string, unknown>): Promise<void> {
  const collection = typeof frame.collection === "string" ? frame.collection : "";
  if ((frame.site !== undefined && frame.site !== ws.data.site) || !COLLECTION.test(collection)) return refuse(ws, id);
  if (ws.data.subs.size >= MAX_SUBS_PER_SOCKET && !ws.data.subs.has(id)) {
    ws.send(JSON.stringify({ op: "error", id, error: { code: "invalid_request", message: `too many subscriptions (max ${MAX_SUBS_PER_SOCKET})` } }));
    return;
  }
  const site = await openSite(ws.data.site);
  const rule = site ? collectionRule(await sitePolicies(site.name), collection) : null;
  if (!site || !openReadable(rule, ws.data.session)) return refuse(ws, id);
  if (ws.readyState !== 1) return;

  dropSub(ws, id);
  ws.data.subs.set(id, collection);
  const key = scope(site.name, collection);
  if (!subscribers.has(key)) subscribers.set(key, new Map());
  subscribers.get(key)!.set(ws, id);

  if (typeof frame.since === "string" && frame.since) {
    // Events from before the collection was public were never the open origin's to show.
    const since = Number(frame.since);
    const replay = site.exposedFromSeq !== null && Number.isFinite(since) && since >= site.exposedFromSeq
      ? await replaySince(site.name, collection, frame.since)
      : "expired";
    if (replay === "expired") {
      ws.send(JSON.stringify({ op: "error", id, error: { code: "replay_expired", message: "cursor too old, re-list" } }));
      return;
    }
    const docs = await redactDocs(replay.map((ev) => ev.doc), rule);
    replay.forEach((ev, i) => ws.send(JSON.stringify({ op: "event", id, type: ev.type, doc: docs[i], cursor: ev.cursor })));
  }
  ws.send(JSON.stringify({ op: "ack", id }));
}

// Delivery awaits the rule check, so events go out through one queue to keep their order.
let queue: Promise<void> = Promise.resolve();
let feedStarted = false;

async function deliver(ev: ChangeEvent): Promise<void> {
  if (!subscribers.get(scope(ev.site, ev.collection))?.size) return;
  // Checked again here: a redeploy or a visibility flip may have landed since the subscribe.
  const site = await openSite(ev.site);
  const rule = site ? collectionRule(await sitePolicies(site.name), ev.collection) : null;
  if (!site || !rule || site.exposedFromSeq === null || ev.seq <= site.exposedFromSeq) return;
  const [doc] = await redactDocs([ev.doc], rule);
  for (const [ws, id] of subscribers.get(scope(ev.site, ev.collection)) ?? []) {
    if (ws.data.site !== ev.site || ws.data.subs.get(id) !== ev.collection || !openReadable(rule, ws.data.session)) continue;
    ws.send(JSON.stringify({ op: "event", id, type: ev.type, doc, cursor: ev.cursor }));
  }
}

function ensureFeed(): void {
  if (feedStarted) return;
  feedStarted = true;
  onChange((ev) => {
    if (!subscribers.has(scope(ev.site, ev.collection))) return;
    queue = queue.then(() => deliver(ev)).catch(() => {});
  });
}

// After any change to who may view `site`. A site that is no longer servable closes its sockets.
export async function openAccessChanged(site: string): Promise<void> {
  const held = [...sockets].filter((ws) => ws.data.site === site);
  if (!held.length || (await openSite(site))) return;
  for (const ws of held) {
    refuse(ws, undefined);
    ws.close(4403, "not_found");
  }
}

// After a deploy: subscriptions to a collection this socket may no longer read end.
export async function openRulesChanged(site: string): Promise<void> {
  const policies = await sitePolicies(site);
  for (const ws of sockets) {
    if (ws.data.site !== site) continue;
    for (const [id, collection] of [...ws.data.subs]) {
      if (openReadable(collectionRule(policies, collection), ws.data.session)) continue;
      dropSub(ws, id);
      refuse(ws, id);
    }
  }
}

const openHandler = {
  open(ws: WS): void {
    ensureFeed();
    sockets.add(ws);
  },

  async message(ws: WS, raw: string | Buffer): Promise<void> {
    let frame: Record<string, unknown> | null = null;
    if (raw.length <= MAX_FRAME_BYTES) {
      try {
        const parsed = JSON.parse(String(raw));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) frame = parsed;
      } catch { /* refused below */ }
    }
    const id = typeof frame?.id === "string" ? frame.id : undefined;
    if (frame && id && frame.op === "sub" && frame.kind === "db") return subscribe(ws, id, frame);
    if (frame && id && frame.op === "unsub") return dropSub(ws, id);
    refuse(ws, id);
  },

  close(ws: WS): void {
    for (const id of [...ws.data.subs.keys()]) dropSub(ws, id);
    sockets.delete(ws);
    const left = (socketsPerIp.get(ws.data.ip) ?? 1) - 1;
    if (left > 0) socketsPerIp.set(ws.data.ip, left);
    else socketsPerIp.delete(ws.data.ip);
  },
};

interface SocketHandler<T> {
  open(ws: ServerWebSocket<T>): void;
  message(ws: ServerWebSocket<T>, raw: string | Buffer): unknown;
  close(ws: ServerWebSocket<T>): void;
}

// Bun has one websocket handler per server. Open sockets go to this file's handler and
// never reach the private one.
export function withOpenSockets<T>(priv: SocketHandler<T>) {
  const isOpen = (ws: ServerWebSocket<T | OpenSocketData>): ws is WS => (ws.data as { origin?: unknown }).origin === "open";
  return {
    open(ws: ServerWebSocket<T | OpenSocketData>): void {
      if (isOpen(ws)) openHandler.open(ws);
      else priv.open(ws as ServerWebSocket<T>);
    },
    async message(ws: ServerWebSocket<T | OpenSocketData>, raw: string | Buffer): Promise<void> {
      if (isOpen(ws)) await openHandler.message(ws, raw);
      else await priv.message(ws as ServerWebSocket<T>, raw);
    },
    close(ws: ServerWebSocket<T | OpenSocketData>): void {
      if (isOpen(ws)) openHandler.close(ws);
      else priv.close(ws as ServerWebSocket<T>);
    },
  };
}
