# Quickstart

Make a folder with an `index.html`. Deploy it. Done.

```sh
worlds init my-site      # or just write index.html yourself
worlds deploy            # → https://my-site.<your-worlds-host>
```

No CLI? Drag the folder onto your Worlds homepage in the browser, or give Claude the
MCP URL (`<your-worlds-host>/mcp`) and say "deploy this".

Done with a site? `worlds delete my-site --yes`, the ✕ on its card on the homepage, or the MCP
`delete_site` tool. Only the owner (the first uploader) can; files, uploads, collections,
documents and the deploy log go with it, and the name is free to deploy again.

Add superpowers with one script tag — no keys, no config:

```html
<script src="/worlds.js"></script>
<script>
  const me = await worlds.me();
  const posts = worlds.db.collection("guestbook");
  await posts.create({ text: "hello", by: me.name });
  posts.subscribe(ev => render(ev));
</script>
```

Optional `.world.json` at the folder root:

```json
{
  "description": "what this is",
  "category": "tools",
  "tags": ["linear", "retro"],
  "thumbnail": "cover.png",
  "spa_fallback": true
}
```

- **`category`** — one of `games`, `work`, `tools`, `experiments`, `misc` (default). It decides
  which star system your world orbits on the universe map, so the set is fixed; anything
  else is filed under `misc` and the deploy response says so in `warnings`.
- **`tags`** — up to 8 lowercase slugs, yours to invent. Shown on the card and searchable
  (`#retro` in the homepage search, `?q=retro` on the API). Tags never move a world on the map.
- **`thumbnail`** — how the card picture is made. `screenshot` (default) captures the live site
  after deploy; `ai` generates a poster from the name, description and tags; `none` leaves the
  tile blank; or name an image in the bundle (`cover.png`, `art/hero.jpg`) and that is the
  picture, live the moment the deploy lands. `screenshot` falls back to `ai` on an instance with
  no browser, so you get a picture either way.

### Who can see a site

Every site has a visibility, and it is not a `.world.json` key: a deploy never changes it.

- **`restricted`** — only the owner, its contributors and the emails it is shared with. New
  sites start here, unless the instance sets `WORLDS_DEFAULT_VISIBILITY=members`. Everyone else gets the same 404 a site that doesn't exist gets, on the
  page, its uploads, its data, its documents, its sockets and every listing.
- **`members`** — anyone signed in. Sites created before visibility existed are `members`.
- **`public`** — like `members` here, and also served to anyone, signed in or not, on the
  open origin. Only names the operator lists in `WORLDS_OPEN_SITES` can use it, and an
  instance with `WORLDS_PUBLIC_SITES=off` has none.

The owner changes it with an owner token (`worlds login --token …`):

```sh
worlds visibility my-site            # print the mode and who it's shared with
worlds visibility my-site members
worlds share my-site add bob@example.com
worlds share my-site rm bob@example.com
```

The same calls are `GET /api/v1/admin/sites/<site>/access`, `PUT …/visibility`
`{"visibility":"members"}`, `POST …/shares` `{"email":"…"}` and `DELETE …/shares/<email>`.
Taking someone's access away closes their open sockets on the site.

A share makes that person a collaborator on the site's data (db, docs, uploads and realtime),
but only the owner can deploy, delete, or change visibility and shares.

#### The open origin

When the operator sets `WORLDS_OPEN_HOST` (e.g. `static.example.com`), a `public` site's
files are served there at `https://static.example.com/sites/<site>/…`, with no sign-in. Only the
deployed files and assets are served, plus `/worlds.js`; files and folders whose name starts with
`.` (such as `.world.json`) are not. A page there can also read, and subscribe to, the
site's own collections whose rule says `read: "public"`, plus `read: "signed-in"` ones for a
visitor who signed in through the operator's optional Access sign-in (see `sdk.md`, "Public
pages"). Nothing else is reachable on that host: no other collection or site, no writes but a
writer token's (see "Writing from a server"), no uploads, AI, channels or documents, and every
other path gets the same 404. Setting the site back to `members` or
`restricted` takes it off the open origin on the next request and closes its open sockets.

### Document schemas (`.world.json` → `docs`)

A `worlds.doc` document is a Yjs tree the server never interprets, so by default any
client can put anything in it. A site declares, per document-name pattern, which node
types may appear, where, with which attributes, and how big the whole thing may get. The
server checks every update against this before committing it; an update that breaks a
rule is rejected and the sender resyncs, nobody else notices.

```json
{
  "docs": {
    "plan-*": {
      "nodes": {
        "root":      {"children": ["heading", "paragraph", "decision"]},
        "heading":   {"attrs": {"__tag": {"enum": ["h1", "h2", "h3"]}}, "children": ["text"], "maxText": 500},
        "paragraph": {"children": ["text", "linebreak", "link"]},
        "text":      {},
        "linebreak": {},
        "link":      {"attrs": {"__url": {"urlPrefix": ["https://"]}, "__target": {"nullable": true}, "__rel": {"nullable": true}, "__title": {"nullable": true}}, "children": ["text"]},
        "decision":  {"attrs": {"__id": {"ref": "decisions"}}}
      },
      "limits": {"depth": 20, "bytes": 4194304, "perType": {"decision": 200}}
    }
  }
}
```

- The tree shape is the one Lexical's Yjs binding writes: a root `Y.XmlText` named `root`,
  elements as embedded `Y.XmlText` with `__type` plus `__*` attributes, text as a
  `{__type: "text"}` map followed by the string, leaves as a map or `Y.XmlElement`. Any
  editor that writes this shape works; `root` and `typeAttr` are configurable.
- Lexical's base attributes (`__format`, `__style`, `__indent`, `__dir`, `__textFormat`,
  `__textStyle`, `__mode`, `__detail`) are allowed on every node with sane bounds; add or
  override under `commonAttrs`.
- Attribute rules: `type` (`string|int|number|bool|json|object|any`), `enum`, `maxLen`, `min`, `max`,
  `urlPrefix`, `nullable`, and `ref` — the value must be the id of a document in that
  collection of this site, checked at commit. `object` walks a nested map (Lexical keeps a
  node's state in one `__state` attribute) key by key through `props`, refusing undeclared
  keys unless `open: true`. Anything not declared is a violation.
- `children` lists what may sit directly beneath a node; absent means the node is a leaf.
  `maxText` caps the characters directly inside one node.
- `limits`: `depth`, `bytes` (Yjs state), `nodes`, `textChars`, `perType`.

### Collection rules (`.world.json` → `collections`, `uploads`)

Without rules, anyone signed in can read and write every collection of a site. A rule
narrows that for one collection, or for every collection matching a pattern ending in `*`.
An exact name beats a pattern, and a longer pattern beats a shorter one. A bad rule fails
the deploy.

```json
{
  "collections": {
    "settings":   {"read": "owner", "write": "owner"},
    "guestbook*": {"create_only": true, "max_docs": 5000,
                   "fields": {"name": {"type": "string", "maxLen": 40, "plainText": true},
                              "text": {"type": "string", "maxLen": 500, "plainText": true}}}
  },
  "uploads": {"write": "owner"}
}
```

- `read`: `owner` limits listing, getting and subscribing to the site's owner and
  contributors, cross-site reads and MCP `db_query` included. `signed-in` and `public` keep
  the default.
- `write`: `owner` limits create, update, replace, increment and delete to the owner and
  contributors. `token` also refuses browser sessions, so only an owner's API token can
  write here, and a writer token can on the open origin (see "Writing from a server").
  `signed-in` and `anonymous` keep the default on the private origin. On the open origin they
  let visitors create documents (see "Guestbooks and anonymous writes").
- `create_only: true`: anyone may create, but only the owner and contributors may change or
  delete a document.
- `fields`: the attribute rules from document schemas, one per top-level key. Undeclared keys
  are refused. `plainText: true` refuses `<` and `>` in any string of that field.
- `max_bytes` (at most 65536) caps one document's JSON size, `max_docs` the collection's
  document count.
- `read: "public"` also serves the collection on the open origin, when the site is `public`.
  Documents there carry no `created_by`, unless the rule sets `expose_author: true`, which
  shows the author's handle (never their email), or `token:<label>` for a writer token's.
- `per_ip_per_hour` and `turnstile` only apply to visitors' creates on the open origin; the
  private origin does not use them.

A deploy whose rules widen a collection (`read: "public"`, or `write: "token"` or
`"anonymous"`, where its rule was narrower or absent before) is refused with 403 unless it
comes with an owner token and the form field `allow_widen=1`: `worlds deploy --allow-widen`
after `worlds login --token …`. Narrowing a rule needs neither. A site page shares its
viewer's cookie, so this keeps a page from publishing its own data.
- `uploads.write`: `signed-in` (default) lets anyone signed in add a new file; `owner` limits
  it to the owner and contributors. Replacing an existing name or deleting a file always
  needs the owner or a contributor.

### Writing from a server

A job outside the browser, like a game server or a status check, writes into a public site with
a writer token. The owner mints one per job, scoped to one site, some collections and some ops
(`create`, `upsert`, `patch`, `delete`):

```sh
worlds token create --site status-page --collections servers --ops upsert --label "status job"
```

The collection's rule has to let tokens write:

```json
{"collections": {"servers": {"read": "public", "write": "token", "fields": {"players": {"type": "number"}}}}}
```

The job then writes on the open origin, naming the site in `x-worlds-site`:

```sh
curl -X PUT https://static.example.com/api/v1/db/servers/main \
  -H "authorization: Bearer $WORLDS_TOKEN" \
  -H "x-worlds-site: status-page" \
  -H "content-type: application/json" \
  -d '{"players": 12}'
```

- `POST /api/v1/db/<col>` creates (`create`). `PUT …/<col>/<id>` creates the document under
  that id, or replaces it if it exists (`upsert`), so a job keeps one document per key without
  reading first. `PATCH` merges (`patch`) and `DELETE` deletes (`delete`). A new id is 1-128
  letters, digits, `_`, `.`, `:` or `-`.
- The rule must say `write: "token"` or `"anonymous"`. Its `fields`, `max_bytes`, `max_docs` and
  `create_only` apply as they do on the private origin. Under `create_only` a token can create
  documents but not replace, patch or delete them.
- An invalid, expired or revoked token gets 401 `unauthorized`. So does an owner token, which
  only works on the private origin, and a writer token sent to the private origin. A request
  with no `Authorization` header is a visitor's write (see "Guestbooks and anonymous writes").
- Anything a valid token may not do (another site, collection or op, or a collection whose rule
  doesn't let tokens write) gets the open origin's plain 404.
- A token's documents record `created_by: "token:<id>"`. The open origin hides it, or under
  `expose_author` shows `token:<label>`, so label the token the way it should appear.
- Subscribers on both origins see these writes like any other. Each token may write 600 times
  a minute (then 429 `rate_limited`), and a request body is at most 256KB plus 4KB.

### Guestbooks and anonymous writes

A public site's page can take writes from its visitors, like a guestbook, a wish box or a poll.
Visitors can only create documents, and only in collections whose rule says
`write: "anonymous"`:

```json
{
  "collections": {
    "guestbook": {
      "read": "public", "write": "anonymous", "create_only": true,
      "per_ip_per_hour": 3, "max_docs": 5000,
      "fields": {"name": {"type": "string", "maxLen": 40},
                 "msg":  {"type": "string", "maxLen": 280}}
    }
  }
}
```

```js
await worlds.db.collection("guestbook").create({ name, msg });
```

Deploying this rule widens the collection, so it needs an owner token and `--allow-widen`.

- Only a create from the site's own page counts: the request must carry this origin's `Origin`
  header, `Sec-Fetch-Site` (when sent) must be `same-origin`, and the body must be
  `application/json`. Anything else, another site's page posting from its visitors' browsers
  included, gets the open origin's plain 404, and so does a collection whose rule doesn't let
  visitors write.
- Replacing, patching, deleting or incrementing gets 403 `forbidden`. The owner and
  contributors moderate on the private origin, where they can delete any document as usual.
- `write: "signed-in"` takes creates only from a visitor signed in on the open origin (see
  "Signing in on the open origin" in the SDK docs). Anyone else gets 401 `unauthorized`, so the
  page can call `worlds.signIn()`. Signed-in visitors can't replace, patch or delete their own
  documents there yet either.
- Every string is plain text: `<` and `>` are refused (400) in values, and in keys when the rule
  declares no `fields`. A field can opt out with `plainText: false`. Even so, put visitors' text
  on the page with `textContent`, never `innerHTML`.
- Declare `fields`. Without them any JSON object is accepted, up to 4 levels deep and 32 keys.
- Caps, each refused with 429 `rate_limited` and a `retry_after`, and nothing written:
  `per_ip_per_hour` creates per collection per visitor address (default 20), 120 an hour per
  address across all sites, and 2000 an hour per site.
- `max_docs` defaults to 10,000 and `max_bytes` to 4096 when the rule leaves them out. A full
  collection is 429 `quota_exceeded`. A body over `max_bytes` plus 1KB is 413 before it is read.
- `turnstile: true` also needs a [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/)
  widget on the page. Pass its answer with `create(data, { turnstile: token })`. A missing or
  failed answer is 403 `forbidden`. The operator sets `WORLDS_TURNSTILE_SECRET`; without it every
  create into such a collection is 503 `maintenance`.
- An anonymous visitor's document records `created_by: "anon:<hash>"`, a hash of their address
  and the day, so the owner can spot a flood on the private origin. It never stores the address
  and can't be turned back into it. A signed-in visitor's records their handle. The open origin
  hides both, or under `expose_author` shows `anonymous` or the handle.
- These caps hold for signed-in visitors too, by address.

## Connectors (operator setup)

A site can call an external service through the platform's own credential — `worlds.connect`.
The browser never sees a key.

Grants live in the environment, next to the token, and nowhere else. That is deliberate: a
`.world.json` key or a column on the site would be written by whoever deployed the site, so
a site could grant itself access to a credential it should never hold. The environment is the
one place an unprivileged user provably cannot reach. Administering a grant is "edit the
secret, restart the pod" — that is the property, not a limitation.

```
WORLDS_CONNECTORS='[{
  "name": "linear",
  "url": "https://mcp.linear.app/mcp",
  "token_env": "LINEAR_MCP_TOKEN",
  "sites": {
    "retro": {
      "tools": ["create_issue", "list_teams"],
      "args":  {"create_issue": {"teamId": "9f2c…"}},
      "stamp": {"create_issue": ["description"]}
    }
  }
}]'
LINEAR_MCP_TOKEN=lin_api_…
```

- **`token_env` names the variable; the token never goes in the registry** — this blob ends up
  in a `kubectl describe` and in log lines, and the secret should not.
- **`args` are forced server-side**, overriding whatever the caller sent. The `retro` site may
  file an issue and may not choose the team, even if someone edits the page in devtools. A
  tool-name allowlist alone cannot do that.
- **`stamp` appends provenance** to the named text fields: `via <site> · requested by <person>`.
- A site with no grant sees an empty `list()` rather than an error, so a page can
  feature-detect. `not_found` covers both "no such connector" and "not granted", so existence
  cannot be probed; `forbidden` means the connector is granted but that tool is not.
- A malformed registry **refuses to boot**. A typo must not silently disable Linear.
- Prefer a read-only endpoint where the service offers one (Linear publishes
  `https://mcp.linear.app/mcp/readonly`).

Every call is written to `connector_calls` — connector, tool, site, the arguments actually
sent, outcome, duration — keyed on the session identity, which is not forgeable. Kept 90 days.
In path routing the calling *site* is a header the client supplies, so the allowlist stops
accidents rather than determined people; the audit row is the control that holds.

Limits: 100 calls / user / day, 200 / site / hour, 64KB of arguments.

What Worlds is not for: anything external-facing, secrets (there are no permissions),
heavy compute, cron jobs. Scheduled reports become "refresh when opened, ping Slack when off".
