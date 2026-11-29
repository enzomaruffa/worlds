# worlds.js — the SDK

One script tag: `<script src="/worlds.js"></script>`. Sets `window.worlds`. Anything that
talks to the server returns a promise, and every rejection is a `WorldsError` with
`{code, message, status}`. Fire-and-forget realtime sends (`ws.channel().publish`,
`actors.set/setMetadata/send`) and the local helpers (`toast`, `id`, `esc`, …) are
synchronous and return nothing.

Every primitive that holds resources — `room`, `rooms`, `actors`, `idle`, `countdown` —
is torn down with **`destroy()`**, and `stop()` is accepted everywhere as the same call.
Every `on*`/`subscribe` returns an unsubscribe function.

## Identity

```js
const me = await worlds.me();   // {email, name, handle, avatar_url}
await worlds.ready;             // resolves once the site context is loaded
worlds.site;                    // {name, url} — populated after `await worlds.ready`
```

## Public pages (the open origin)

A `public` site is also served to anyone at `https://<open-host>/sites/<site>/`. The same
`/worlds.js` works there, with no sign-in needed. The SDK notices it is on that host from the
`/sites/<site>/` path and the host's `/api/v1/site` answer, and then:

- `worlds.me()` resolves `null` for a visitor, and nothing redirects to sign-in. When the
  operator has turned on sign-in for the open origin (below) and the visitor signed in, it
  resolves `{email, handle}`.
- `worlds.db.collection(c)` can `list`, `get` and `subscribe` to the site's own collections
  whose `.world.json` rule says `read: "public"`, and, for a signed-in visitor, `read: "signed-in"`.
  Documents come without `created_by` unless the rule sets `expose_author: true`. `create`
  works in collections whose rule says `write: "anonymous"`, or `write: "signed-in"` for a
  signed-in visitor (see "Guestbooks and anonymous writes" in the quickstart). Any other
  collection, site or write rejects `not_found`, and changing a document rejects `forbidden`.
- `worlds.ws`, `actors`, `room`, `rooms` and `doc` report a `forbidden` error (to `onError`, or
  the console); `worlds.ws.ping()` rejects. There is no leave pill and no visit beacon.

```js
worlds.signIn();          // go through sign-in and come back to this page
await worlds.signOut();   // end this browser's session (on the open origin, the page reloads)
```

### Signing in on the open origin

Sign-in there is optional and off by default. It goes through a Cloudflare Access
application that covers only `/auth/login` on the open host. Access signs the visitor in and
forwards the request with a signed JWT. Worlds checks it against the team's keys and sets
its own session cookie for the open host, valid for 30 days. That session only counts on
`public` sites: it makes `read: "signed-in"` collections readable and fills in `me()`. It
never opens a `members` or `restricted` site, and it is not a session on the platform
origin. Sites on the open origin share one host, so one sign-in covers every public site.

To turn it on, the operator:

1. In Cloudflare Zero Trust, adds a self-hosted Access application whose only destination
   is `<open-host>/auth/login` (the path, not the whole host).
2. Gives it an Allow policy listing the emails that may sign in, with Google (or any
   identity provider that supplies an email) as the login method.
3. Copies the application's AUD tag, and the team domain (`<team>.cloudflareaccess.com`).
4. Sets `WORLDS_OPEN_ACCESS_TEAM` to the team domain and `WORLDS_OPEN_ACCESS_AUD` to the AUD
   tag, next to a random `WORLDS_SESSION_SECRET`, and restarts Worlds.

Without both variables, `/auth/login` on the open host is the same 404 as any other path.

When the server closes the socket with code 4401 or 4403 (sign-in needed, or the site went
private), the SDK stops reconnecting, on either origin.

## Errors

Every rejected promise is a `WorldsError` — `{ code, message, status, retryAfter? }`.
`code` comes from a frozen registry, so you can branch on it reliably:

`unauthorized` · `invalid_request` · `not_found` · `forbidden` · `conflict` ·
`payload_too_large` · `rate_limited` (carries `retryAfter` seconds) · `quota_exceeded` ·
`reserved_name` · `replay_expired` · `upstream_error` (AI provider) · `maintenance` ·
`internal`.

(`retry_after` still reads the same value — the wire envelope spells it that way.)

```js
try { await c.create(doc); }
catch (e) { if (e.code === "quota_exceeded") toast("easy there!"); else throw e; }
```

The SDK redirects to sign-in on session expiry, so you never handle auth yourself. It does
not retry: a failed request rejects and retrying is your call.

## Database — `worlds.db`

Named collections of JSON documents (≤256KB each), scoped to your site automatically.

```js
const c = worlds.db.collection("posts");
const doc = await c.create({ title: "hi", votes: 0 });   // {id, data, created_by, created_at, updated_at}
await c.create(data, { turnstile: token });              // a Turnstile answer, for a rule with `turnstile: true`
await c.get(doc.id);
await c.update(doc.id, { title: "hi!" });                 // shallow merge
await c.replace(doc.id, { title: "fresh" });         // creates it under that id if missing
await c.increment(doc.id, "votes", 2);                    // atomic — no read-modify-write races
await c.delete(doc.id);
const page = await c.list({ filter: { votes: { gt: 0 } }, sort: "-votes", limit: 20 });
const stop = c.subscribe(ev => { /* {type: create|update|delete, doc} */ });
await worlds.db.collections();                            // {items:[{name, docs}]} — what this site has

// Optimistic concurrency: pass the `updated_at` you read; a moved doc rejects `conflict`.
await c.update(doc.id, { title: "hi!" }, { ifUpdatedAt: doc.updated_at });
```

Filters: `{field: value}` equality or `{gt,gte,lt,lte,ne,in}`, dot paths allowed, AND only.
Subscriptions survive reconnects (cursor replay); after long offline gaps the SDK re-lists for you.

### Reading other worlds

Reads are open across worlds (you could see the data by visiting the site anyway); writes
always stay with the owning site:

```js
const sites = worlds.db.site("home").collection("sites");   // the platform's own site registry
await sites.list();                                        // read-only: list/get/subscribe
sites.subscribe(ev => addPlanet(ev.doc));                  // this is how the universe map works
await worlds.db.site("home").collections();                // same shape as worlds.db, one site over
```

## AI — `worlds.ai`

```js
const { text, usage } = await worlds.ai.complete("one-line haiku about plex");
const { text: t2 } = await worlds.ai.complete({ messages, system, model: "smart", max_tokens: 500 });
// stream tokens as they arrive — resolves with the same {text, model, usage} either way:
await worlds.ai.complete({ prompt, stream: true, onToken: (chunk) => append(chunk) });
const { vector } = await worlds.ai.embed("some text");
const { url } = await worlds.ai.image("a tiny planet", { size: "1024" });
await worlds.ai.models();   // discover the available model aliases
```

Models are aliases (`fast`, `smart`) — never raw provider ids. Daily per-user caps apply.

## Uploads — `worlds.uploads`

```js
const { url } = await worlds.uploads.put(file);   // ≤25MB, 1GB per site
await worlds.uploads.list();
await worlds.uploads.delete("photo.jpg");
```

Deleting a file, or putting over an existing name, is for the site's owner and contributors;
anyone else gets `forbidden`. `.world.json` `uploads` can limit new files too (see the quickstart).

## Documents — `worlds.doc`

One **server-held collaborative document** per name: a CRDT document the server keeps the
authoritative copy of, persists every accepted update before anyone sees it, and fans out
to everyone subscribed. `worlds.doc` is the transport only — bring Yjs (that is what the
server speaks) and wire it in:

```js
import * as Y from "https://cdn.jsdelivr.net/npm/yjs@13/+esm";
const ydoc = new Y.Doc();
const transport = worlds.doc("plan-main", {
  onState:  (state)  => Y.applyUpdate(ydoc, state, "server"),       // initial load
  onUpdate: (update) => Y.applyUpdate(ydoc, update, "server"),      // a committed update
  onReset:  (state)  => { /* the epoch moved: rebuild ydoc from `state` */ },
  onRejected: (state, { reason }) => { /* your update was refused: resync from `state` */ },
});
ydoc.on("update", (u, origin) => { if (origin !== "server") transport.send(u); });
await transport.ready;
```

- **Commit before ack.** An update is validated on a scratch copy, written to the database,
  and only then acknowledged and relayed. A crash can only lose what nobody was told was
  accepted.
- **Rejected, not rolled back.** An update that fails the site's declared schema (see the
  `docs` rules in `.world.json`) never touches the live document; the sender gets
  `onRejected` with the current state and nobody else notices.
- **Epochs.** `transport.epoch` is the document's generation. It moves only on a
  *rotation*: a client with the content model hands in a compact state
  (`POST /api/v1/docs/<name>/rotate {epoch, state}`), which becomes epoch+1 with an empty
  log. Every subscriber gets `onReset`. The server never decodes content, so it never
  compacts on its own; past 4MB of state it sets `onStatus({rotateWanted: true})`.
- A reconnecting subscription asks for the whole state again (not the tail), so a client can
  diff and re-send edits it made while the socket was down — that is what `onState` firing
  again on reconnect is for.
- A `maintenance` error on the subscription (the room is re-homing after a pod died, or the
  database blinked) is retried with backoff — `onStatus({reconnecting: true})` fires meanwhile —
  and only surfaces through `onError` after eight failed attempts.
- Cursors, selections and presence ride a normal channel: `worlds.ws.channel("doc:" + name)`.

Services and agents use the same document over HTTP with a bearer identity:
`GET /api/v1/docs` · `GET /api/v1/docs/<name>` → `{epoch, seq, state}` ·
`GET /api/v1/docs/<name>/updates?epoch=&since=` · `POST /api/v1/docs/<name>/updates {epoch, update}`
→ `{seq}` (409 `conflict` on a stale epoch, 400 `invalid_request` with `rule` on a schema
violation) · `POST /api/v1/docs/<name>/rotate` · `DELETE /api/v1/docs/<name>` (site contributors and services; subscribers get an `error` frame and the name is free again — `worlds.docs.remove(name)` from a page). States and updates are base64.

## Realtime channels — `worlds.ws`

A **stateless topic broadcast**: publish an event to a named channel, everyone
subscribed gets it. No per-member state, no zones — just fan-out. Reach for it for
chat, drawing strokes, buzzers, reactions, announcements. (For per-member *state*
that persists between frames — poses, cursors, "who's near me" — use `worlds.actors`;
for one shared authoritative doc + a roster, use `worlds.room`.)

```js
const ch = worlds.ws.channel("cursors");
ch.publish({ x, y });                       // ≤16KB JSON, fire-and-forget
const stop = ch.subscribe(msg => { /* {payload, from: {handle, name}, at} */ });
ch.presence(list => { /* [{handle, name}] currently on this channel */ });
```

**Who's on the instance.** Channels and actors are scoped to one site, so nothing else can
see across worlds. `worlds.ws.platform()` can — read-only, so it never becomes a way into
another site's traffic:

```js
worlds.ws.platform(members => {
  // [{handle, name, site}] — everyone signed in, and the world they're in
});
```

Fires on subscribe and again whenever anyone connects or disconnects. Two tabs on one site
count once; the same person in two worlds appears twice. Departure is socket close, so
someone who loses their connection lingers until the socket actually drops.

**Latency.** `worlds.ws.ping()` measures the live socket and stays out of the publish
budget, so a page can measure itself without spending what it is measuring:

```js
const { rtt, serverAt, skew } = await worlds.ws.ping();
```

`rtt` is the round trip in ms. `skew` is how far the server's clock is ahead of yours,
derived by assuming the trip is symmetric — often it isn't, so use it to line up shared
deadlines, not as a measurement. Rejects if the socket is disconnected rather than
queueing, since a reply that lands after a reconnect would be timing a different socket.

## Rooms — `worlds.room` / `worlds.rooms`

A **room** is one named shared space for everyone on the site. It rolls the two
things every multiplayer app re-implements into one primitive:

- **the roster** — a live list of who's here, a stable host, ready toggles, and a
  clean start / return-to-lobby. The roster **always includes you**, even before
  the server echoes your own presence back, so the host never flickers and a fresh
  joiner is never mistaken for "everyone left".
- **the state** — pass `initial` and the room also carries ONE authoritative
  document (a board, a quiz, a round): load-or-created, kept live, and guarded
  against out-of-order writes by a hidden `_rev`.

A waiting room is just a room with no `initial`. A board game is a room with one.

```js
const r = worlds.room("chess", {
  minPlayers: 2,             // smallest roster that may start (default 1)
  maxPlayers: 2,             // roster cap → fills `full` (default 0 = unlimited)
  autoStart: true,           // host starts once everyone is ready (default true)
  initial: () => ({ board: blank(), turn: "x" }),  // omit for a roster-only room
  onChange: (s) => render(s),      // roster OR state changed
  onStart:  (s) => beginGame(s),   // fires on every client when the game starts
  onReturn: (s) => showLobby(s),   // fires on every client on return-to-lobby
});

await r.ready;                // resolves once loaded/created + identity is known
r.toggleReady();              // or r.setReady(true/false)
r.start();                    // host-only; broadcasts start to everyone
r.returnToLobby();            // send everyone back to the waiting room
r.isHost;                     // am I the host (first to join, stable for the room's life)?
r.members;                    // [{handle,name,ready,isMe,isHost}]

r.state;                      // current shared doc (null if no `initial`)
await r.set(next);            // full replace, monotonic
await r.merge({ turn: "o" }); // shallow-merge onto current, then write
await r.reset();              // back to initial (+ optional overrides)
r.onChange((s) => render(s)); // ONE subscription; fires on roster OR state change
r.leave();                    // alias r.destroy()
```

The snapshot `s` (from `r.snapshot()` and `onChange(s)`): `{ me,
members:[{handle,name,ready,isMe,isHost}], host, isHost, ready, readyCount, total,
allReady, full, started, loaded, state }`. `ready` is whether **you** are ready;
`loaded` is `true` once presence has reported at least once (gate "opponent left"
checks on it); `state` is the shared doc.

`set`/`merge` return `false` only when the write itself failed (network, HTTP). They do
**not** detect a conflict: the room writes with no precondition, so two clients writing at
once is last-write-wins and the later one silently wins. Add your own turn/seat gating for
stricter games (see the connect4 example), or write through
`worlds.db` directly with `update(id, patch, {ifUpdatedAt})`, which does reject a stale
write with `code === "conflict"`. For a
db-driven start, pass `autoStart:false` and trigger your own start from `onChange`
when `s.allReady`.

`key` (advanced) lets one collection hold more than one room's doc — defaults to
`${name}-main`; `worlds.rooms` uses it under the hood to pack many rooms into a
single collection.

### Many rooms — `worlds.rooms`

The plural is a live **directory** of concurrent rooms — a lobby browser with
private join codes. Each `create`/`join`/`joinByCode` hands back a normal
`worlds.room` scoped to its own instance. Reach for it when a site needs more than
one match at a time (many chess tables, several quizzes, private party rooms).

```js
const hall = worlds.rooms("chess", {
  minPlayers: 2, maxPlayers: 2,
  initial: () => ({ board: blank(), turn: "x" }),  // each room gets its own state
  onList: (rooms) => renderTables(rooms),          // public list changed (live)
});

hall.list();                                  // RoomInfo[] of open rooms right now
const r = await hall.create({ name: "Enzo's table" });   // make one, join it
const r = await hall.join(roomId);            // join a listed room
const r = await hall.joinByCode("K7QF");      // join by code (works for private)
await hall.create({ private: true });         // hidden from the list, code-only
await hall.leave();                           // leave the room; the hall stays live
hall.current;                                 // the joined room (or null)
hall.destroy();                               // tear the whole directory down
```

Note the one place the two primitives read differently: on a single `worlds.room`,
`leave()` **is** `destroy()` — the room is the thing you're in. On a `hall`, `leave()`
only leaves the joined room and keeps the directory live, so `destroy()` is the teardown.
Destroying the joined room directly (`hall.current.destroy()`) also detaches the hall, so
it can't be left heartbeating a room you already left.

Each returned room also carries `r.id` and `r.code` (show the code so others can
join). `RoomInfo`: `{ id, code, name, host, members, count, max, status:"open"|
"playing", full, private, createdAt, updatedAt }`. The room's host mirrors its
roster into the directory and heartbeats it; rooms whose host goes quiet for
`ttlMs` (default 45s) are swept, so the list self-heals after crashes and closed
tabs.

## Realtime actors — `worlds.actors`

The realtime tier for per-member **presence**, beside `worlds.ws` (ephemeral
broadcast) and `worlds.room` (one authoritative doc). Each member carries three
flexible, generic payloads — all routed by the server **only to same-zone peers**:

- **state** — last-value, frame-rate (`set`): coalesced, rate-capped, snapshot-on-join.
- **metadata** — infrequent fields (team, level, status) kept apart from frame state.
- **events** — discrete one-off messages (`send`/`onEvent`): a horn, a hit, a ping.

Together that's the whole "who's near me and what are they doing" surface, so you
stop pairing actors with a second `ws.channel`. Zone interest-management turns the
per-tick `O(N²)` fan-out of a raw channel into `O(N · zone)`, so a crowd scales; a
joiner gets an instant in-zone snapshot, and the server rate-caps the flush so no
client can melt a room by publishing faster.

```js
const net = worlds.actors("race", {
  zoneKey: (s) => s.cell,    // interest zone from state — same zone = see each other
  rate: 15,                  // server flush Hz, 1..20 (default 15; the first member sets it)
  metadata: { team: "a" },   // optional initial per-member metadata
  // observer: true,         // watch a zone read-only — invisible to peers (replays, leaderboards, mod tools)
});

net.set({ x, y, cell });                          // frame STATE (zone via zoneKey)
net.setMetadata({ level: 6 });                    // merge METADATA (infrequent)
net.send({ t: "horn" });                          // one-off EVENT to in-zone peers
net.send({ key }, { to: peerId });                // …or to exactly one member
net.onChange((id, state, peer) => draw(peer));    // peer = {id, handle, name, state, metadata}
net.onEvent((id, payload, from) => honk(id));     // a peer's discrete event (from = {id,handle,name})
net.onLeave((id) => remove(id));                  // peer left my zone or disconnected
net.others();                                     // [{id, handle, name, state, metadata}] in my zone
net.destroy();                                    // unsubscribe + drop listeners
```

`id` is the peer's stable per-tab id (`worlds.id()`). A **zone** is any string you
derive from state — make it **spatial** (a grid cell) and you sync only nearby peers
no matter how many connect. `set` is fire-and-forget at frame rate (coalesced to the
latest between flushes); `setMetadata` merges and rides the same flush; `send` is
delivered immediately, never stored. `send(payload, {to: id})` reaches one member
instead of the zone — that's how you deal a hand or a key card without putting the
secret in shared state where every player can read it. All three payloads are ephemeral (≤16KB each) —
keep anything that must survive a reload in `worlds.db` / `worlds.room`. Pass
`observer: true` to watch a zone read-only — you still get snapshots/updates/events
but stay invisible to peers and your `set`/`send` are no-ops (replays, leaderboards,
moderation). The racing example uses `send`/`onEvent` for a press-**H** horn.

### Which realtime primitive?

| Need | Use |
|---|---|
| Fire an event to everyone, no per-member identity/state | `worlds.ws.channel` |
| Per-member live state + nearby events, scales to a crowd | `worlds.actors` |
| One shared authoritative doc + a roster/lobby (turn-based, boards) | `worlds.room` |
| Many concurrent rooms with join codes (a lobby browser) | `worlds.rooms` |

**Trust model:** realtime is **client-authoritative** — peers relay each other's
state, the server does not validate gameplay. Keep authoritative results (scores,
unlocks) in `worlds.db`, and for competitive play prefer deterministic, seedable
logic you can audit from the db log.

## Utility building blocks

Small things every multiplayer/collab site re-implements — included so you don't:

```js
worlds.toast("saved!");                 // self-contained transient toast (injects its own element)
worlds.id();                            // stable per-tab id — attach as `cid` to ws msgs to skip your own echo
worlds.colorFor(handle);                // deterministic "hsl(…)" color — same handle → same color everywhere
worlds.uniqByHandle(members);           // dedupe a presence list by handle → [{handle, name}]
worlds.esc(userText);                   // HTML-escape before innerHTML
const t = worlds.countdown(endsAt, { onTick: (ms) => …, onEnd: () => … }); // t.destroy() to cancel
```

Every site also gets an automatic **"◐ Worlds" leave pill** (top-left) that flies the
visitor back to the universe — so no world is a dead end. Opt out with
`window.__worldsNoLeave = true` before the `worlds.js` tag.

## Idle / offline progress — `worlds.idle`

The battery every incremental / tend-it game re-implements: remember when the player
was last here, credit the (capped) time they were away, and show a "while you were
away" summary. The SDK owns the generic half — `lastSeen`, capped elapsed, a
heartbeat (auto on tab-hide + unload), and a self-contained summary modal. Your game
owns the specific half — how its world advances over N seconds.

```js
const idle = worlds.idle("my-game", { cap: 8 * 3600 });   // cap = max credited seconds (default 8h)
const secs = await idle.elapsed();        // capped seconds since last visit, or null (first/too-short)
if (secs) {
  const report = advanceMyWorld(secs);    // YOUR catch-up math → e.g. { dew: 120, honey: 4 }
  idle.summary(report, { title: "While you were away" }); // standard modal; pass render(report)->html to theme it
}
idle.beat();                              // stamp "last here = now" (also auto on hide/unload)
```

Persistence of `lastSeen`: `store:"local"` (default) → `localStorage`; `store:"db"` →
a per-player `worlds.db` doc; `store:"none"` → you own it (pass `lastSeen` in) — for a
game that already saves its own state + timestamp. Gaps under `min` (default 30s) and
the first visit return `null`. `elapsed()` consumes the gap once, so a quick reload
won't double-credit.

## Notify — `worlds.notify`

```js
await worlds.notify.slack("#my-channel", "the dashboard went red");
```

Capped per user/day and always stamped with the site + sender. Notify, never impersonate.

## Connectors — `worlds.connect`

Call an external service — Linear, GitHub, anything speaking MCP — through the platform's
own credential. The browser never sees a key.

```js
await worlds.connect.list();            // {items:[{name, tools}]} — what this site may reach
await worlds.connect.tools("linear");   // the allowed tools and their input schemas

const issue = await worlds.connect.call("linear", "create_issue", {
  title: "Standups run long",
  description: "From the sprint 42 retro",
});
```

Which connectors a site may reach, which tools it may call, and which arguments are pinned
are **operator configuration**, not site configuration: a site cannot grant itself access,
and cannot override a pinned argument even by rewriting its own JavaScript. That is how the
retro board can file an issue without being able to choose the team.

Calls go out under the platform's service token, so the external system sees the bot, not
you — requests are stamped with the site and the requester instead, and every call is
written to an audit log keyed on your identity. A site with no grant sees an empty `list()`
rather than an error, so a page can feature-detect.

Nothing is retried internally: a repeated `create_issue` would file the issue twice, so a
timeout is yours to decide about. Guard against double-writes by recording the result.

Errors: `not_found` (no such connector, or this site isn't granted it — the same code for
both, so existence can't be probed), `forbidden` (granted the connector, not that tool),
`quota_exceeded`, `rate_limited`, `payload_too_large`, `upstream_error` (the service failed
or rejected the call — carries the service's own message).
