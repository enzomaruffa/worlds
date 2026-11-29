/* worlds.js v1 — GENERATED from sdk/src/ by 'bun run build:sdk'. Do not edit by hand. */
(() => {

  // sdk/src/error.ts
  class WorldsError extends Error {
    code;
    status;
    retryAfter;
    constructor(code, message, status = 0, retryAfter) {
      super(message);
      this.name = "WorldsError";
      this.code = code;
      this.status = status;
      this.retryAfter = retryAfter;
    }
    get retry_after() {
      return this.retryAfter;
    }
  }

  // sdk/src/origin.ts
  var candidate = (() => {
    if (typeof location === "undefined")
      return null;
    return location.pathname.match(/^\/sites\/([^/]+)\//)?.[1] ?? null;
  })();
  var open = candidate ? null : false;
  var answer = null;
  async function probe(name) {
    try {
      const res = await fetch("/api/v1/site", { headers: { "x-worlds-csrf": "1", "x-worlds-site": name } });
      const s = res.ok ? await res.json() : null;
      open = !!s && typeof s.url === "string" && new URL(s.url, location.href).pathname === `/sites/${name}/`;
      if (open)
        answer = s;
    } catch {
      open = false;
    }
    return open;
  }
  var openOrigin = candidate ? probe(candidate) : Promise.resolve(false);
  var originPending = () => open === null;
  var isOpen = () => open === true;
  var openSiteName = () => open === false ? null : candidate;
  var openSiteAnswer = () => answer;

  // sdk/src/http.ts
  function currentSite() {
    if (typeof location === "undefined")
      return null;
    const open2 = openSiteName();
    if (open2)
      return open2;
    const m = location.pathname.match(/^\/app\/([^/]+)/);
    if (m)
      return decodeURIComponent(m[1]);
    return location.hostname.split(".")[0] || null;
  }
  function siteHeaders() {
    if (typeof location === "undefined")
      return {};
    const m = location.pathname.match(/^\/app\/([^/]+)/);
    return m ? { "x-worlds-site": m[1] } : {};
  }
  var HEADERS = { "x-worlds-csrf": "1", ...siteHeaders() };
  openOrigin.then((o) => {
    if (o)
      HEADERS["x-worlds-site"] = openSiteName();
  });
  async function call(method, path, body, opts = {}) {
    if (originPending())
      await openOrigin;
    const init = { method, headers: { ...HEADERS, ...opts.headers ?? {} } };
    if (body instanceof FormData) {
      init.body = body;
    } else if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch (e) {
      throw new WorldsError("internal", `network error: ${e.message}`, 0);
    }
    if (res.status === 401 && !isOpen()) {
      location.assign(`/auth/login?rd=${encodeURIComponent(location.href)}`);
      throw new WorldsError("unauthorized", "session expired, redirecting", 401);
    }
    if (res.status === 204)
      return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = data && data.error || {};
      const code = err.code || (isOpen() && res.status === 404 ? "not_found" : "internal");
      throw new WorldsError(code, err.message || res.statusText, res.status, err.retry_after);
    }
    return data;
  }

  // sdk/src/socket.ts
  var FINAL_CLOSE = new Set([4401, 4403]);
  var OPEN_ONLY_DB = "worlds.ws, actors, rooms and docs need sign-in; on the open origin only worlds.db subscriptions work";
  var allowedOnOpen = (f) => f.op === "unsub" || f.op === "sub" && f.kind === "db";
  function refuseOnOpen(sub) {
    const error = { code: "forbidden", message: OPEN_ONLY_DB };
    if (sub.onError)
      sub.onError(error);
    else
      console.warn("[worlds] realtime error", error.code, error.message);
  }
  var sock = {
    ws: null,
    backoff: 1000,
    stopped: false,
    waitingForOrigin: false,
    nextId: 1,
    subs: new Map,
    outbox: [],
    connectionListeners: new Set,
    pending: new Map,
    onConnection(fn) {
      this.connectionListeners.add(fn);
      return () => this.connectionListeners.delete(fn);
    },
    open() {
      if (this.stopped || this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1))
        return;
      if (originPending()) {
        if (!this.waitingForOrigin) {
          this.waitingForOrigin = true;
          openOrigin.then(() => {
            this.waitingForOrigin = false;
            this.open();
          });
        }
        return;
      }
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const m = location.pathname.match(/^\/app\/([^/]+)/);
      const site = isOpen() ? openSiteName() : m ? m[1] : null;
      const q = site ? `?site=${encodeURIComponent(site)}` : "";
      this.ws = new WebSocket(`${proto}//${location.host}/api/v1/socket${q}`, "worlds.v1");
      this.ws.onopen = () => {
        this.backoff = 1000;
        for (const fn of this.connectionListeners)
          fn("open");
        for (const [id, sub] of this.subs) {
          if (isOpen() && !allowedOnOpen(sub.frame)) {
            this.subs.delete(id);
            refuseOnOpen(sub);
            continue;
          }
          const frame = { ...sub.frame, id };
          if (sub.cursor)
            frame.since = sub.cursor;
          this.ws.send(JSON.stringify(frame));
        }
        for (const f of this.outbox)
          if (!isOpen() || allowedOnOpen(f))
            this.ws.send(JSON.stringify(f));
        this.outbox = [];
      };
      this.ws.onmessage = (m2) => {
        let f;
        try {
          f = JSON.parse(m2.data);
        } catch {
          return;
        }
        const waiter = f.id && this.pending.get(f.id);
        if (waiter) {
          this.pending.delete(f.id);
          waiter(f);
          return;
        }
        const sub = f.id && this.subs.get(f.id);
        if (!sub)
          return;
        if (f.op === "event") {
          sub.cursor = f.cursor || sub.cursor;
          sub.handler({ type: f.type, doc: f.doc });
        } else if (f.op === "msg") {
          sub.handler({ payload: f.payload, from: f.from, at: f.at });
        } else if (f.op === "platform" && sub.onPlatform) {
          sub.onPlatform(f.members || []);
        } else if (f.op === "presence" && sub.onPresence) {
          sub.onPresence(f.members);
        } else if (f.op === "actors_snapshot" && sub.onSnapshot) {
          sub.onSnapshot(f.actors || []);
        } else if (f.op === "actors" && sub.onActors) {
          sub.onActors(f.updates || []);
        } else if (f.op === "actor_event" && sub.onActorEvent) {
          sub.onActorEvent(f.from, f.payload);
        } else if (f.op === "actors_leave" && sub.onActorLeave) {
          sub.onActorLeave(f.ids || []);
        } else if (typeof f.op === "string" && f.op.startsWith("doc_") && sub.onDoc) {
          sub.onDoc(f);
        } else if (f.op === "error") {
          if (f.error?.code === "replay_expired" && sub.onExpired) {
            sub.cursor = null;
            sub.onExpired();
          } else if (sub.onError) {
            sub.onError(f.error ?? { code: "internal", message: "unknown realtime error" });
          } else {
            console.warn("[worlds] realtime error", f.error?.code, f.error?.message);
          }
        }
      };
      this.ws.onclose = (ev) => {
        for (const fn of this.connectionListeners)
          fn("closed");
        if (FINAL_CLOSE.has(ev.code)) {
          this.stopped = true;
          this.outbox = [];
          return;
        }
        if (this.subs.size === 0 && this.outbox.length === 0)
          return;
        setTimeout(() => this.open(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, 30000);
      };
    },
    send(frame) {
      if (this.stopped || isOpen() && !allowedOnOpen(frame))
        return;
      this.open();
      if (this.ws && this.ws.readyState === 1)
        this.ws.send(JSON.stringify(frame));
      else
        this.outbox.push(frame);
    },
    subscribe(frame, handler, extras = {}) {
      return this.sub(frame, handler, extras).off;
    },
    request(frame, timeoutMs = 5000) {
      return new Promise((resolve, reject) => {
        const id = `q${this.nextId++}`;
        let settled = false;
        const timer = setTimeout(() => {
          settled = true;
          this.pending.delete(id);
          reject(new WorldsError("upstream_error", "socket request timed out", 504));
        }, timeoutMs);
        const finish = (fn) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            fn();
          }
        };
        this.pending.set(id, (f) => finish(() => {
          if (f.op === "error")
            reject(new WorldsError(f.error?.code || "internal", f.error?.message || "realtime error", 500));
          else
            resolve(f);
        }));
        const send = () => {
          if (settled)
            return;
          if (this.stopped || isOpen()) {
            finish(() => {
              this.pending.delete(id);
              reject(new WorldsError("forbidden", this.stopped ? "the server closed this page's socket" : OPEN_ONLY_DB, 403));
            });
            return;
          }
          if (this.ws && this.ws.readyState === 1)
            this.ws.send(JSON.stringify({ ...frame, id }));
          else
            finish(() => {
              this.pending.delete(id);
              reject(new WorldsError("upstream_error", "socket is not connected", 503));
            });
        };
        this.open();
        if (this.stopped || isOpen() || this.ws && this.ws.readyState === 1)
          send();
        else {
          const off = this.onConnection(() => {
            off();
            send();
          });
        }
      });
    },
    sub(frame, handler, extras = {}) {
      const id = `s${this.nextId++}`;
      const entry = { frame, handler, cursor: null, ...extras };
      if (isOpen() && !allowedOnOpen(frame)) {
        queueMicrotask(() => refuseOnOpen(entry));
        return { id, entry, off: () => {} };
      }
      this.subs.set(id, entry);
      this.open();
      if (this.ws && this.ws.readyState === 1)
        this.ws.send(JSON.stringify({ ...frame, id }));
      const off = () => {
        this.subs.delete(id);
        if (this.ws && this.ws.readyState === 1)
          this.ws.send(JSON.stringify({ op: "unsub", id }));
      };
      return { id, entry, off };
    }
  };

  // sdk/src/db.ts
  function collections(otherSite) {
    const q = otherSite ? `?site=${encodeURIComponent(otherSite)}` : "";
    return call("GET", `/api/v1/db${q}`);
  }
  function collection(name, otherSite) {
    const base = `/api/v1/db/${encodeURIComponent(name)}`;
    const siteQ = otherSite ? `site=${encodeURIComponent(otherSite)}` : "";
    const withSite = (path) => siteQ ? `${path}${path.includes("?") ? "&" : "?"}${siteQ}` : path;
    const readOnly = () => Promise.reject(new WorldsError("invalid_request", "cross-world access is read-only", 400));
    return {
      create: (data, opts = {}) => otherSite ? readOnly() : call("POST", base, data, opts.turnstile ? { headers: { "cf-turnstile-response": opts.turnstile } } : {}),
      get: (id) => call("GET", withSite(`${base}/${encodeURIComponent(id)}`)),
      update: (id, patch, opts = {}) => {
        if (otherSite)
          return readOnly();
        const version = opts.ifUpdatedAt ?? opts.if_updated_at;
        return call("PATCH", `${base}/${encodeURIComponent(id)}`, patch, version ? { headers: { "if-unmodified-since-version": version } } : {});
      },
      replace: (id, data) => otherSite ? readOnly() : call("PUT", `${base}/${encodeURIComponent(id)}`, data),
      delete: (id) => otherSite ? readOnly() : call("DELETE", `${base}/${encodeURIComponent(id)}`),
      increment: (id, field, by = 1) => otherSite ? readOnly() : call("POST", `${base}/${encodeURIComponent(id)}/increment`, { field, by }),
      list: (opts = {}) => {
        const q = new URLSearchParams;
        if (opts.filter)
          q.set("filter", JSON.stringify(opts.filter));
        if (opts.sort)
          q.set("sort", opts.sort);
        if (opts.limit)
          q.set("limit", String(opts.limit));
        if (opts.cursor)
          q.set("cursor", opts.cursor);
        const qs = q.toString();
        return call("GET", withSite(qs ? `${base}?${qs}` : base));
      },
      subscribe: (handler) => sock.subscribe({ op: "sub", kind: "db", collection: name, ...otherSite ? { site: otherSite } : {} }, handler, {
        onExpired: async () => {
          let cursor;
          do {
            const url = cursor ? `${base}?cursor=${encodeURIComponent(cursor)}` : base;
            const page = await call("GET", withSite(url));
            for (const doc of page.items)
              handler({ type: "update", doc });
            cursor = page.next_cursor ?? undefined;
          } while (cursor);
        }
      })
    };
  }

  // sdk/src/ai.ts
  var ai = {
    complete: (promptOrOpts) => {
      const opts = typeof promptOrOpts === "string" ? { prompt: promptOrOpts } : promptOrOpts;
      return opts.stream ? streamComplete(opts) : call("POST", "/api/v1/ai/complete", opts);
    },
    embed: (text) => call("POST", "/api/v1/ai/embed", { text }),
    image: (prompt, opts = {}) => call("POST", "/api/v1/ai/image", { prompt, ...opts }),
    models: () => call("GET", "/api/v1/ai/models")
  };
  async function streamComplete(opts) {
    const { onToken, ...body } = opts;
    const res = await fetch("/api/v1/ai/complete", {
      method: "POST",
      headers: { ...HEADERS, "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    if (res.status === 401) {
      location.assign(`/auth/login?rd=${encodeURIComponent(location.href)}`);
      throw new WorldsError("unauthorized", "session expired, redirecting", 401);
    }
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      const err = data && data.error || {};
      throw new WorldsError(err.code || "internal", err.message || res.statusText, res.status, err.retry_after);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder;
    let buf = "";
    let text = "";
    let model = body.model || "fast";
    let usage = { input_tokens: 0, output_tokens: 0 };
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        break;
      buf += dec.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf(`

`)) >= 0) {
        const line = buf.slice(0, sep).split(`
`).find((l) => l.startsWith("data:"));
        buf = buf.slice(sep + 2);
        if (!line)
          continue;
        try {
          const obj = JSON.parse(line.slice(5).trim());
          if (obj.delta) {
            text += obj.delta;
            onToken?.(obj.delta);
          }
          if (obj.model)
            model = obj.model;
          if (obj.usage)
            usage = obj.usage;
        } catch {}
      }
    }
    return { text, model, usage };
  }

  // sdk/src/uploads.ts
  var uploads = {
    put: (file, opts = {}) => {
      const form = new FormData;
      form.set("file", file);
      if (opts.name)
        form.set("name", opts.name);
      return call("POST", "/api/v1/uploads", form);
    },
    list: () => call("GET", "/api/v1/uploads"),
    delete: (name) => call("DELETE", `/api/v1/uploads/${encodeURIComponent(name)}`)
  };

  // sdk/src/channels.ts
  var ws = {
    channel(name) {
      return {
        publish: (payload) => sock.send({ op: "pub", id: `p${sock.nextId++}`, channel: name, payload }),
        subscribe: (handler) => sock.subscribe({ op: "sub", kind: "channel", channel: name }, handler),
        presence: (handler) => sock.subscribe({ op: "sub", kind: "channel", channel: name, presence: true }, () => {}, { onPresence: handler })
      };
    },
    platform(handler) {
      return sock.subscribe({ op: "sub", kind: "platform" }, () => {}, { onPlatform: handler });
    },
    async ping() {
      const t0 = performance.now();
      const f = await sock.request({ op: "ping" });
      const rtt = performance.now() - t0;
      return { rtt, serverAt: f.at, skew: f.at - (Date.now() - rtt / 2) };
    }
  };

  // sdk/src/notify.ts
  var notify = {
    slack: (target, text) => call("POST", "/api/v1/notify/slack", { target, text })
  };

  // sdk/src/connect.ts
  var connect = {
    list: () => call("GET", "/api/v1/connect"),
    tools: (name) => call("GET", `/api/v1/connect/${encodeURIComponent(name)}/tools`),
    call: (name, tool, args = {}) => call("POST", `/api/v1/connect/${encodeURIComponent(name)}/call`, { tool, args }).then((r) => r.result)
  };

  // sdk/src/room.ts
  function room(name, opts = {}) {
    const chan = ws.channel(opts.channel || name);
    const hasState = opts.initial !== undefined;
    const col = hasState ? collection(name) : null;
    const key = opts.key || `${name}-main`;
    const cid = globalThis.crypto && typeof globalThis.crypto.randomUUID === "function" ? globalThis.crypto.randomUUID() : `c${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const autoStart = opts.autoStart !== false;
    const minPlayers = Math.max(1, opts.minPlayers ?? 1);
    const maxPlayers = Math.max(0, opts.maxPlayers ?? 0);
    let me = opts.me ? { handle: opts.me.handle, name: opts.me.name || opts.me.handle } : null;
    let presence = [];
    let loaded = false;
    let started = false;
    let dead = false;
    const ready = {};
    let docId = null;
    let state = null;
    let rev = 0;
    let unsubState = null;
    const listeners = new Set;
    if (opts.onChange)
      listeners.add(opts.onChange);
    function seed() {
      const init = typeof opts.initial === "function" ? opts.initial() : opts.initial ?? {};
      return { ...init };
    }
    function uniq(list) {
      const seen = new Set;
      const out = [];
      for (const m of list || []) {
        if (m && m.handle && !seen.has(m.handle)) {
          seen.add(m.handle);
          out.push({ handle: m.handle, name: m.name || m.handle });
        }
      }
      return out;
    }
    function roster() {
      return uniq([...me ? [me] : [], ...presence]);
    }
    function hostHandle() {
      if (presence.length)
        return presence[0].handle;
      return me ? me.handle : null;
    }
    function isHost() {
      return !!me && hostHandle() === me.handle;
    }
    function readyCount() {
      return roster().filter((p) => ready[p.handle]).length;
    }
    function allReady() {
      const r = roster();
      return r.length >= minPlayers && r.every((p) => ready[p.handle]);
    }
    function snapshot() {
      const r = roster();
      const host = hostHandle();
      return {
        me,
        host: host ? r.find((p) => p.handle === host) ?? null : null,
        isHost: isHost(),
        ready: !!(me && ready[me.handle]),
        readyCount: readyCount(),
        total: r.length,
        allReady: allReady(),
        full: maxPlayers > 0 && r.length >= maxPlayers,
        started,
        loaded,
        state: hasState ? state : null,
        members: r.map((p) => ({
          handle: p.handle,
          name: p.name,
          ready: !!ready[p.handle],
          isMe: !!(me && p.handle === me.handle),
          isHost: p.handle === host
        }))
      };
    }
    function emit() {
      if (dead)
        return;
      const s = snapshot();
      for (const fn of listeners) {
        try {
          fn(s);
        } catch {}
      }
    }
    function pub(msg) {
      chan.publish({ _p: 1, cid, ...msg });
    }
    function maybeAutoStart() {
      if (autoStart && isHost() && !started && allReady())
        start();
    }
    function setReady(val) {
      if (!me)
        return;
      ready[me.handle] = !!val;
      pub({ t: "ready", handle: me.handle, name: me.name, ready: !!val });
      emit();
      maybeAutoStart();
    }
    function toggleReady() {
      setReady(!(me && ready[me.handle]));
    }
    function start() {
      if (!isHost() || started)
        return;
      if (roster().length < minPlayers)
        return;
      started = true;
      pub({ t: "start", handle: me.handle });
      emit();
      opts.onStart?.(snapshot());
    }
    function returnToLobby() {
      started = false;
      for (const k of Object.keys(ready))
        ready[k] = false;
      pub({ t: "return", handle: me?.handle });
      emit();
      opts.onReturn?.(snapshot());
    }
    function setStarted(val) {
      started = !!val;
    }
    function adopt(doc, own) {
      if (!doc || !doc.data)
        return;
      const incoming = doc.data;
      if (incoming._room !== key && doc.id !== docId)
        return;
      if (!own && state && (incoming._rev || 0) < rev)
        return;
      docId = doc.id;
      state = incoming;
      rev = incoming._rev || 0;
      emit();
    }
    async function loadState() {
      if (!col)
        return;
      const page = await col.list({ filter: { _room: key }, sort: "-created_at", limit: 1 });
      const found = page.items[0];
      if (found) {
        docId = found.id;
        state = found.data;
        rev = state._rev || 0;
      } else {
        const created = await col.create({ ...seed(), _room: key, _rev: 0 });
        docId = created.id;
        state = created.data;
        rev = 0;
      }
      const off = col.subscribe((ev) => {
        if (!ev || !ev.doc)
          return;
        const d = ev.doc;
        if (d.id === docId || d.data && d.data._room === key) {
          if (ev.type === "delete") {
            docId = null;
            state = { ...seed(), _room: key, _rev: rev };
            emit();
            return;
          }
          adopt(d, false);
        }
      });
      if (dead)
        off();
      else
        unsubState = off;
    }
    async function write(next) {
      if (!col)
        return false;
      if (!docId) {
        try {
          await opened;
        } catch {}
      }
      const payload = { ...next, _room: key, _rev: rev + 1 };
      try {
        if (!docId) {
          const created = await col.create({ ...payload, _rev: rev + 1 });
          adopt(created, true);
          return true;
        }
        const res = await col.replace(docId, payload);
        adopt(res, true);
        return true;
      } catch {
        return false;
      }
    }
    const unsubPresence = chan.presence((members) => {
      presence = uniq(members || []);
      const live = new Set(roster().map((p) => p.handle));
      for (const h of Object.keys(ready))
        if (!live.has(h))
          delete ready[h];
      loaded = true;
      emit();
      maybeAutoStart();
    });
    const unsubMsg = chan.subscribe((msg) => {
      const p = msg && msg.payload;
      if (!p || !p._p || p.cid === cid)
        return;
      if (p.t === "ready" && p.handle) {
        ready[p.handle] = !!p.ready;
        if (p.started && !started) {
          started = true;
          emit();
          opts.onStart?.(snapshot());
        }
        emit();
        maybeAutoStart();
      } else if (p.t === "start") {
        if (!started) {
          started = true;
          emit();
          opts.onStart?.(snapshot());
        }
      } else if (p.t === "return") {
        started = false;
        for (const k of Object.keys(ready))
          ready[k] = false;
        emit();
        opts.onReturn?.(snapshot());
      } else if (p.t === "hello" && p.handle) {
        if (me)
          pub({ t: "ready", handle: me.handle, name: me.name, ready: !!ready[me.handle], started });
      }
    });
    function announce() {
      if (!me)
        return;
      if (!(me.handle in ready))
        ready[me.handle] = false;
      pub({ t: "hello", handle: me.handle, name: me.name });
      emit();
      maybeAutoStart();
    }
    const opened = (async () => {
      if (!me) {
        try {
          const m = await call("GET", "/api/v1/me");
          if (!dead)
            me = { handle: m.handle, name: m.name || m.handle };
        } catch {}
      }
      if (hasState) {
        try {
          await loadState();
        } catch {}
      }
      if (!dead)
        announce();
      return snapshot();
    })();
    return {
      ready: opened,
      setReady,
      toggleReady,
      start,
      returnToLobby,
      setStarted,
      set: (next) => write(next),
      merge: (patch) => write({ ...state || {}, ...patch }),
      reset: (overrides) => write({ ...seed(), ...overrides || {} }),
      refetch: async () => {
        try {
          if (col && docId)
            adopt(await col.get(docId), true);
        } catch {}
      },
      snapshot,
      onChange(fn) {
        listeners.add(fn);
        if (loaded || hasState && state) {
          try {
            fn(snapshot());
          } catch {}
        }
        return () => listeners.delete(fn);
      },
      get me() {
        return me;
      },
      get isHost() {
        return isHost();
      },
      get members() {
        return snapshot().members;
      },
      get state() {
        return hasState ? state : null;
      },
      leave() {
        this.destroy();
      },
      stop() {
        this.destroy();
      },
      destroy() {
        dead = true;
        try {
          unsubPresence?.();
        } catch {}
        try {
          unsubMsg?.();
        } catch {}
        try {
          unsubState?.();
        } catch {}
        unsubState = null;
      }
    };
  }

  // sdk/src/rooms.ts
  var CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  function randInts(n) {
    const out = [];
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
      const buf = new Uint32Array(n);
      globalThis.crypto.getRandomValues(buf);
      for (let i = 0;i < n; i++)
        out.push(buf[i]);
    } else {
      for (let i = 0;i < n; i++)
        out.push(Math.floor(Math.random() * 4294967295));
    }
    return out;
  }
  function makeCode() {
    return randInts(4).map((r) => CODE_ALPHABET[r % CODE_ALPHABET.length]).join("");
  }
  function makeId() {
    return randInts(3).map((r) => r.toString(36)).join("").slice(0, 10);
  }
  function rooms(name, opts = {}) {
    const dir = collection(name);
    const hasState = opts.initial !== undefined;
    const ttlMs = Math.max(5000, opts.ttlMs ?? 45000);
    const docs = new Map;
    const listeners = new Set;
    let current = null;
    let currentDbId = null;
    let stopMirror = null;
    let heartbeat = null;
    let lastMirror = "";
    let dead = false;
    function toInfo(doc) {
      const d = doc.data || {};
      const max = Number(d.max || 0);
      const count = Number(d.count || (d.members ? d.members.length : 0));
      return {
        id: d.id,
        code: d.code,
        name: d.name || d.id,
        host: d.host || null,
        members: Array.isArray(d.members) ? d.members : [],
        count,
        max,
        status: d.status === "playing" ? "playing" : "open",
        full: max > 0 && count >= max,
        private: !!d.private,
        createdAt: doc.created_at,
        updatedAt: doc.updated_at
      };
    }
    function fresh(doc) {
      const t = Date.parse(doc.updated_at || doc.created_at || "");
      return !Number.isFinite(t) || Date.now() - t < ttlMs;
    }
    function sweepable(doc) {
      const t = Date.parse(doc.updated_at || doc.created_at || "");
      return Number.isFinite(t) && Date.now() - t > ttlMs * 4;
    }
    function computeList() {
      const out = [];
      for (const doc of docs.values()) {
        if (!doc.data || !doc.data._dir || doc.data.private)
          continue;
        if (!fresh(doc))
          continue;
        out.push(toInfo(doc));
      }
      out.sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0);
      return out;
    }
    function pushList() {
      if (dead)
        return;
      const list = computeList();
      for (const fn of listeners) {
        try {
          fn(list);
        } catch {}
      }
    }
    async function sweep() {
      for (const [dbId, doc] of [...docs.entries()]) {
        if (dbId === currentDbId)
          continue;
        if (doc.data && doc.data._dir && sweepable(doc)) {
          docs.delete(dbId);
          try {
            await dir.delete(dbId);
          } catch {}
          try {
            await deleteStateDoc(doc.data.id);
          } catch {}
        }
      }
    }
    async function deleteStateDoc(instId) {
      if (!hasState)
        return;
      try {
        const page = await dir.list({ filter: { _room: `inst:${instId}` }, limit: 1 });
        if (page.items[0])
          await dir.delete(page.items[0].id);
      } catch {}
    }
    const unsubDir = dir.subscribe((ev) => {
      if (!ev || !ev.doc)
        return;
      if (ev.type === "delete") {
        if (docs.delete(ev.doc.id))
          pushList();
        return;
      }
      if (!ev.doc.data || !ev.doc.data._dir)
        return;
      docs.set(ev.doc.id, ev.doc);
      pushList();
    });
    if (opts.onList)
      listeners.add(opts.onList);
    (async () => {
      try {
        const page = await dir.list({ filter: { _dir: 1 }, sort: "-created_at", limit: 100 });
        for (const doc of page.items)
          docs.set(doc.id, doc);
        pushList();
      } catch {}
    })();
    const sweeper = setInterval(() => {
      sweep().then(pushList);
    }, Math.min(ttlMs, 20000));
    function detach() {
      if (stopMirror) {
        try {
          stopMirror();
        } catch {}
        stopMirror = null;
      }
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (current) {
        try {
          current.destroy();
        } catch {}
      }
      current = null;
      currentDbId = null;
      lastMirror = "";
    }
    function open2(id, code, dbId, max) {
      detach();
      const r = room(name, {
        channel: `${name}:${id}`,
        key: `inst:${id}`,
        initial: hasState ? opts.initial : undefined,
        minPlayers: opts.minPlayers,
        maxPlayers: max || opts.maxPlayers,
        autoStart: opts.autoStart,
        onChange: opts.onChange,
        onStart: opts.onStart,
        onReturn: opts.onReturn
      });
      r.id = id;
      r.code = code;
      current = r;
      currentDbId = dbId;
      function mirror(s) {
        if (!s.isHost || currentDbId !== dbId)
          return;
        const patch = {
          host: s.host,
          members: s.members.map((m) => ({ handle: m.handle, name: m.name })),
          count: s.total,
          status: s.started ? "playing" : "open"
        };
        const sig = JSON.stringify(patch);
        if (sig === lastMirror)
          return;
        lastMirror = sig;
        dir.update(dbId, patch).catch(() => {});
      }
      const roomDestroy = r.destroy.bind(r);
      let torn = false;
      r.destroy = () => {
        if (torn)
          return;
        torn = true;
        roomDestroy();
        if (current === r)
          detach();
      };
      stopMirror = r.onChange(mirror);
      heartbeat = setInterval(() => {
        const s = r.snapshot();
        if (s.isHost && currentDbId === dbId) {
          dir.update(dbId, { count: s.total }).then((updated) => {
            if (updated)
              docs.set(dbId, updated);
            pushList();
          }).catch(() => {});
        }
      }, 15000);
      return r;
    }
    async function findByInstanceId(id) {
      for (const doc of docs.values())
        if (doc.data && doc.data._dir && doc.data.id === id)
          return doc;
      try {
        const page = await dir.list({ filter: { _dir: 1, id }, limit: 1 });
        return page.items[0] || null;
      } catch {
        return null;
      }
    }
    return {
      list: () => computeList(),
      onList(fn) {
        listeners.add(fn);
        try {
          fn(computeList());
        } catch {}
        return () => listeners.delete(fn);
      },
      async create(o = {}) {
        const id = makeId();
        const used = new Set;
        for (const doc of docs.values())
          if (doc.data?.code)
            used.add(doc.data.code);
        let code = makeCode();
        for (let i = 0;i < 8 && used.has(code); i++)
          code = makeCode();
        const max = Math.max(0, o.max ?? opts.maxPlayers ?? 0);
        const data = {
          _dir: 1,
          id,
          code,
          name: o.name || `Room ${code}`,
          private: !!o.private,
          status: "open",
          host: null,
          members: [],
          count: 0,
          max
        };
        const created = await dir.create(data);
        docs.set(created.id, created);
        pushList();
        return open2(id, code, created.id, max);
      },
      async join(id) {
        const doc = await findByInstanceId(id);
        if (!doc)
          throw new WorldsError("not_found", "no such room", 404);
        const info = toInfo(doc);
        if (info.full)
          throw new WorldsError("conflict", "room is full", 409);
        return open2(info.id, info.code, doc.id, info.max);
      },
      async joinByCode(code) {
        const want = String(code || "").toUpperCase().trim();
        let doc = null;
        for (const d of docs.values())
          if (d.data && d.data._dir && d.data.code === want)
            doc = d;
        if (!doc) {
          try {
            const page = await dir.list({ filter: { _dir: 1, code: want }, limit: 1 });
            doc = page.items[0] || null;
          } catch {}
        }
        if (!doc)
          throw new WorldsError("not_found", "no room with that code", 404);
        const info = toInfo(doc);
        if (info.full)
          throw new WorldsError("conflict", "room is full", 409);
        return open2(info.id, info.code, doc.id, info.max);
      },
      async leave() {
        const r = current;
        const dbId = currentDbId;
        if (!r || !dbId)
          return;
        const s = r.snapshot();
        const instId = r.id;
        detach();
        if (s.isHost && s.total <= 1) {
          try {
            await dir.delete(dbId);
          } catch {}
          docs.delete(dbId);
          await deleteStateDoc(instId);
          pushList();
        }
      },
      get current() {
        return current;
      },
      destroy() {
        dead = true;
        detach();
        try {
          unsubDir?.();
        } catch {}
        clearInterval(sweeper);
        listeners.clear();
      },
      stop() {
        this.destroy();
      }
    };
  }

  // sdk/src/util.ts
  var _id = null;
  function id() {
    if (!_id) {
      _id = globalThis.crypto && typeof globalThis.crypto.randomUUID === "function" ? globalThis.crypto.randomUUID() : `c-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
    }
    return _id;
  }
  function colorFor(seed) {
    let h = 0;
    const s = String(seed ?? "");
    for (let i = 0;i < s.length; i++)
      h = h * 31 + s.charCodeAt(i) >>> 0;
    return `hsl(${h % 360} 68% 56%)`;
  }
  function uniqByHandle(list) {
    const seen = new Set;
    const out = [];
    for (const m of list || []) {
      if (m && m.handle && !seen.has(m.handle)) {
        seen.add(m.handle);
        out.push({ handle: m.handle, name: m.name || m.handle });
      }
    }
    return out;
  }
  function esc(s) {
    const d = document.createElement("div");
    d.textContent = s == null ? "" : String(s);
    return d.innerHTML;
  }
  function countdown(endsAt, opts) {
    const interval = opts.interval ?? 250;
    let h = null;
    let ended = false;
    function stop() {
      if (h) {
        clearInterval(h);
        h = null;
      }
    }
    function tick() {
      const left = Math.max(0, endsAt - Date.now());
      opts.onTick(left);
      if (left <= 0 && !ended) {
        ended = true;
        stop();
        opts.onEnd?.();
      }
    }
    h = setInterval(tick, interval);
    tick();
    return { stop, destroy: stop };
  }

  // sdk/src/actors.ts
  function actors(name, opts = {}) {
    const cid = id();
    const states = new Map;
    const changeFns = new Set;
    const eventFns = new Set;
    const leaveFns = new Set;
    let zone = opts.zone != null ? String(opts.zone) : "";
    let stopped = false;
    function emitChange(rec) {
      for (const fn of changeFns)
        try {
          fn(rec.id, rec.state, rec);
        } catch {}
    }
    function emitLeave(peer) {
      for (const fn of leaveFns)
        try {
          fn(peer);
        } catch {}
    }
    function emitEvent(from, payload) {
      for (const fn of eventFns)
        try {
          fn(from.id, payload, from);
        } catch {}
    }
    function ingest(list) {
      if (!Array.isArray(list))
        return;
      for (const a of list) {
        if (!a || typeof a.id !== "string" || a.id === cid)
          continue;
        let rec = states.get(a.id);
        if (!rec)
          rec = { id: a.id, handle: a.handle || a.id, name: a.handle || a.id, state: undefined, metadata: {} };
        if (a.handle)
          rec.handle = a.handle;
        if (a.name)
          rec.name = a.name;
        if (a.state !== undefined)
          rec.state = a.state;
        if (a.meta)
          rec.metadata = { ...rec.metadata, ...a.meta };
        states.set(a.id, rec);
        emitChange(rec);
      }
    }
    const subFrame = {
      op: "sub",
      kind: "actors",
      channel: name,
      zone,
      cid,
      rate: opts.rate,
      meta: opts.metadata,
      observer: opts.observer
    };
    const stopSub = sock.subscribe(subFrame, () => {}, {
      onSnapshot: (list) => {
        const keep = new Set((list || []).map((a) => a && a.id).filter(Boolean));
        for (const peer of [...states.keys()])
          if (!keep.has(peer)) {
            states.delete(peer);
            emitLeave(peer);
          }
        ingest(list);
      },
      onActors: (list) => ingest(list),
      onActorEvent: (from, payload) => {
        if (from && from.id !== cid)
          emitEvent(from, payload);
      },
      onActorLeave: (ids) => {
        if (!Array.isArray(ids))
          return;
        for (const peer of ids)
          if (states.delete(peer))
            emitLeave(peer);
      }
    });
    return {
      set(state) {
        if (stopped || opts.observer)
          return;
        if (opts.zoneKey)
          zone = subFrame.zone = String(opts.zoneKey(state));
        sock.send({ op: "set", id: "set", channel: name, cid, state, zone });
      },
      setMetadata(patch) {
        if (stopped || opts.observer || !patch)
          return;
        sock.send({ op: "ameta", id: "ameta", channel: name, cid, meta: patch });
      },
      send(payload, sendOpts) {
        if (stopped || opts.observer)
          return;
        sock.send({ op: "aevent", id: "aevent", channel: name, cid, payload, ...sendOpts?.to ? { to: sendOpts.to } : {} });
      },
      others: () => [...states.values()],
      onChange(fn) {
        changeFns.add(fn);
        return () => changeFns.delete(fn);
      },
      onEvent(fn) {
        eventFns.add(fn);
        return () => eventFns.delete(fn);
      },
      onLeave(fn) {
        leaveFns.add(fn);
        return () => leaveFns.delete(fn);
      },
      destroy() {
        stopped = true;
        try {
          stopSub();
        } catch {}
        states.clear();
        changeFns.clear();
        eventFns.clear();
        leaveFns.clear();
      },
      stop() {
        this.destroy();
      }
    };
  }

  // sdk/src/doc.ts
  function toBase64(bytes) {
    let s = "";
    for (let i = 0;i < bytes.length; i += 32768) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    }
    return btoa(s);
  }
  function fromBase64(s) {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0;i < bin.length; i++)
      out[i] = bin.charCodeAt(i);
    return out;
  }
  var docs = {
    list: () => call("GET", "/api/v1/docs"),
    remove: (name) => call("DELETE", `/api/v1/docs/${encodeURIComponent(name)}`)
  };
  function doc(name, handlers) {
    let epoch = 0;
    let seq = 0;
    let resolveReady = () => {};
    const ready = new Promise((r) => resolveReady = r);
    const frame = { op: "sub", kind: "doc", doc: name };
    let resubAttempts = 0;
    const offConnection = sock.onConnection((state) => {
      if (state !== "closed")
        return;
      entry.cursor = null;
      handlers.onStatus?.({ bytes: 0, rotateWanted: false, reconnecting: true });
    });
    const { id: id2, entry, off } = sock.sub(frame, () => {}, {
      onDoc: (f) => {
        if (f.op === "doc_state") {
          epoch = f.epoch;
          resubAttempts = 0;
          seq = f.seq;
          frame.epoch = epoch;
          entry.cursor = String(seq);
          handlers.onState(fromBase64(f.state), { epoch, seq, bytes: f.bytes ?? 0 });
          resolveReady();
        } else if (f.op === "doc_update") {
          seq = f.seq;
          entry.cursor = String(seq);
          handlers.onUpdate(fromBase64(f.update), { seq });
        } else if (f.op === "doc_ack") {
          if (typeof f.epoch === "number") {
            epoch = f.epoch;
            frame.epoch = epoch;
          }
          seq = Math.max(seq, f.seq);
          entry.cursor = String(seq);
          if (!f.resumed)
            handlers.onAck?.(f.seq);
        } else if (f.op === "doc_reset") {
          epoch = f.epoch;
          seq = f.seq;
          frame.epoch = epoch;
          entry.cursor = String(seq);
          handlers.onReset?.(fromBase64(f.state), { epoch, seq, reason: f.reason ?? "reset" });
        } else if (f.op === "doc_rejected") {
          epoch = f.epoch;
          seq = f.seq;
          frame.epoch = epoch;
          entry.cursor = String(seq);
          handlers.onRejected?.(fromBase64(f.state), { reason: f.reason ?? "rejected", rule: f.rule });
        } else if (f.op === "doc_status") {
          handlers.onStatus?.({ bytes: f.bytes ?? 0, rotateWanted: !!f.rotate_wanted });
        }
      },
      onError: (error) => {
        const transient = error.code === "maintenance" || error.code === "invalid_request" && /subscription/.test(error.message);
        if (transient && resubAttempts < 8) {
          const delay = Math.min(5000, 500 * 2 ** resubAttempts++);
          entry.cursor = null;
          setTimeout(() => sock.send({ ...frame, id: id2 }), delay);
          handlers.onStatus?.({ bytes: 0, rotateWanted: false, reconnecting: true });
          return;
        }
        handlers.onError?.(error);
      }
    });
    return {
      name,
      get epoch() {
        return epoch;
      },
      get seq() {
        return seq;
      },
      ready,
      send(update) {
        sock.send({ op: "doc_update", id: id2, epoch, update: toBase64(update) });
      },
      close: () => {
        offConnection();
        off();
      }
    };
  }

  // sdk/src/idle.ts
  var HOUR = 3600;
  var siteName = () => currentSite() ?? "site";
  var esc2 = (s) => {
    const d = document.createElement("div");
    d.textContent = s == null ? "" : String(s);
    return d.innerHTML;
  };
  function idle(key = "default", opts = {}) {
    const cap = Math.max(0, opts.cap ?? 8 * HOUR);
    const min = Math.max(0, opts.min ?? 30);
    const callerOwns = opts.lastSeen != null;
    const store = opts.store ?? (callerOwns ? "none" : "local");
    const lsKey = `worlds:idle:${siteName()}:${key}`;
    let handle = null, col = null, docId = null, dead = false;
    async function whoami() {
      if (handle)
        return handle;
      try {
        const m = await call("GET", "/api/v1/me");
        handle = m && m.handle;
      } catch {}
      return handle;
    }
    async function readLastSeen() {
      if (callerOwns)
        return opts.lastSeen ?? null;
      if (store === "local") {
        try {
          const v = localStorage.getItem(lsKey);
          return v ? Number(v) : null;
        } catch {
          return null;
        }
      }
      if (store === "db") {
        try {
          col = col || collection("__idle");
          const h = await whoami();
          if (!h)
            return null;
          const page = await col.list({ filter: { _idle: key, handle: h }, limit: 1 });
          const mine = (page.items || [])[0];
          if (mine) {
            docId = mine.id;
            return mine.data.lastSeen ?? null;
          }
        } catch {}
      }
      return null;
    }
    function writeLastSeen(ts) {
      if (callerOwns || store === "none")
        return;
      if (store === "local") {
        try {
          localStorage.setItem(lsKey, String(ts));
        } catch {}
        return;
      }
      if (store === "db") {
        col = col || collection("__idle");
        (async () => {
          try {
            if (docId)
              await col.update(docId, { lastSeen: ts });
            else {
              const h = await whoami();
              const d = await col.create({ _idle: key, handle: h, lastSeen: ts });
              docId = d.id;
            }
          } catch {}
        })();
      }
    }
    async function elapsed() {
      const last = await readLastSeen();
      const now = Date.now();
      writeLastSeen(now);
      if (last == null)
        return null;
      const secs = Math.min(cap, Math.max(0, (now - last) / 1000));
      return secs >= min ? secs : null;
    }
    function beat() {
      if (!dead)
        writeLastSeen(Date.now());
    }
    const onHide = () => {
      if (document.visibilityState === "hidden")
        beat();
    };
    if (typeof document !== "undefined" && store !== "none") {
      document.addEventListener("visibilitychange", onHide);
      window.addEventListener("beforeunload", beat);
    }
    function summary(report, sopts = {}) {
      if (typeof document === "undefined" || !document.body)
        return;
      ensureCss();
      const body = sopts.render ? sopts.render(report) : defaultRender(report);
      const back = document.createElement("div");
      back.className = "worlds-idle-back";
      back.innerHTML = `<div class="worlds-idle-card" role="dialog" aria-modal="true">
      <div class="worlds-idle-title">${esc2(sopts.title || "While you were away")}</div>
      <div class="worlds-idle-body">${body}</div>
      <button class="worlds-idle-x">collect</button></div>`;
      const close = () => {
        back.remove();
        sopts.onClose && sopts.onClose();
      };
      back.addEventListener("click", (e) => {
        if (e.target === back)
          close();
      });
      back.querySelector(".worlds-idle-x").addEventListener("click", close);
      document.body.appendChild(back);
      requestAnimationFrame(() => back.classList.add("show"));
    }
    function stop() {
      dead = true;
      try {
        document.removeEventListener("visibilitychange", onHide);
        window.removeEventListener("beforeunload", beat);
      } catch {}
    }
    return { elapsed, beat, summary, stop, destroy: stop };
  }
  function defaultRender(report) {
    if (report == null)
      return "";
    if (typeof report !== "object")
      return `<p>${esc2(report)}</p>`;
    const rows = Object.entries(report).filter(([, v]) => typeof v !== "object").map(([k, v]) => `<div class="worlds-idle-row"><span>${esc2(k)}</span><b>${esc2(v)}</b></div>`);
    return rows.join("") || "<p>welcome back \uD83C\uDF31</p>";
  }
  var cssDone = false;
  function ensureCss() {
    if (cssDone || typeof document === "undefined")
      return;
    cssDone = true;
    const s = document.createElement("style");
    s.textContent = ".worlds-idle-back{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);opacity:0;transition:opacity .2s}" + ".worlds-idle-back.show{opacity:1}" + ".worlds-idle-card{background:#10161b;color:#e8efe8;border:1px solid #2f4636;border-radius:14px;padding:1.1rem 1.25rem;max-width:min(92vw,24rem);box-shadow:0 18px 60px rgba(0,0,0,.5);font:500 .9rem/1.4 ui-rounded,ui-sans-serif,system-ui,sans-serif;transform:translateY(8px);transition:transform .2s}" + ".worlds-idle-back.show .worlds-idle-card{transform:none}" + ".worlds-idle-title{font-size:1.1rem;font-weight:700;margin-bottom:.6rem}" + ".worlds-idle-row{display:flex;justify-content:space-between;gap:1rem;padding:.18rem 0}.worlds-idle-row b{color:#9fe06a}" + ".worlds-idle-x{margin-top:.9rem;width:100%;cursor:pointer;font:inherit;font-weight:700;padding:.5rem;border-radius:9px;border:1px solid #6cc24a;background:rgba(108,194,74,.16);color:#9fe06a}";
    document.head.appendChild(s);
  }

  // sdk/src/toast.ts
  var el = null;
  var timer = null;
  function ensure() {
    if (el)
      return el;
    if (typeof document === "undefined" || !document.body)
      return null;
    const style = document.createElement("style");
    style.textContent = ".worlds-toast{position:fixed;left:50%;bottom:1.2rem;transform:translateX(-50%) translateY(8px);" + "background:#0c0c0f;border:1px solid #27272a;color:#e4e4e7;padding:.6rem 1rem;border-radius:10px;" + "font:500 .85rem/1.4 ui-sans-serif,system-ui,sans-serif;z-index:2147483647;box-shadow:0 10px 30px rgba(0,0,0,.5);" + "opacity:0;pointer-events:none;transition:opacity .2s ease,transform .2s ease;max-width:min(92vw,420px);text-align:center}" + ".worlds-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}";
    document.head.appendChild(style);
    el = document.createElement("div");
    el.className = "worlds-toast";
    document.body.appendChild(el);
    return el;
  }
  function toast(text, ms = 2400) {
    const t = ensure();
    if (!t)
      return;
    t.textContent = String(text ?? "");
    t.classList.add("show");
    if (timer)
      clearTimeout(timer);
    timer = setTimeout(() => t.classList.remove("show"), ms);
  }

  // sdk/src/leave.ts
  function leaveHref() {
    try {
      if (location.pathname.startsWith("/app/"))
        return "/";
      const parts = location.hostname.split(".");
      if (parts.length > 2)
        return `${location.protocol}//${parts.slice(1).join(".")}/`;
      return "/";
    } catch {
      return "/";
    }
  }
  function mountLeave(site) {
    try {
      if (typeof document === "undefined")
        return;
      if (globalThis.__worldsNoLeave)
        return;
      const name = site && site.name;
      if (name === "home" || name === "universe" || name === "worlds")
        return;
      if (!document.body) {
        document.addEventListener("DOMContentLoaded", () => mountLeave(site), { once: true });
        return;
      }
      if (document.getElementById("__worlds_leave"))
        return;
      const style = document.createElement("style");
      style.textContent = "#__worlds_leave{position:fixed;top:12px;left:12px;z-index:2147483646;display:flex;align-items:center;" + "gap:.45rem;padding:.42rem .8rem .42rem .55rem;border-radius:999px;background:rgba(12,12,15,.72);" + "-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);border:1px solid #27272a;color:#e4e4e7;" + "font:600 13px/1 ui-sans-serif,system-ui,sans-serif;text-decoration:none;box-shadow:0 6px 20px rgba(0,0,0,.4);" + "opacity:.5;transition:opacity .15s ease,transform .15s ease}" + "#__worlds_leave:hover{opacity:1;transform:translateY(-1px);border-color:#f59e0b}" + "#__worlds_leave .wl-ring{width:15px;height:15px;border-radius:50%;border:2px solid #f59e0b;position:relative;flex:none}" + "#__worlds_leave .wl-ring::after{content:'';position:absolute;inset:3.5px;border-radius:50%;background:#fbbf24}" + "@media print{#__worlds_leave{display:none}}";
      document.head.appendChild(style);
      const a = document.createElement("a");
      a.id = "__worlds_leave";
      a.href = leaveHref();
      a.title = "Back to the Worlds universe";
      a.setAttribute("aria-label", "Back to Worlds");
      a.innerHTML = '<span class="wl-ring"></span><span>Worlds</span>';
      document.body.appendChild(a);
    } catch {}
  }

  // sdk/src/index.ts
  var worlds = {
    WorldsError,
    site: { name: null, url: null },
    me: async () => await openOrigin ? call("GET", "/api/v1/me").catch(() => null) : call("GET", "/api/v1/me"),
    db: {
      collection,
      collections: () => collections(),
      site: (name) => ({
        collection: (c) => collection(c, name),
        collections: () => collections(name)
      })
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
    id,
    colorFor,
    uniqByHandle,
    esc,
    countdown,
    toast
  };
  worlds.ready = openOrigin.then((open2) => open2 ? openSiteAnswer() : call("GET", "/api/v1/site")).then((s) => {
    worlds.site = s;
    return s;
  }).catch(() => worlds.site);
  worlds.signIn = () => {
    if (originPending()) {
      openOrigin.then(() => worlds.signIn());
      return;
    }
    const here = new URL(location.href);
    const back = isOpen() ? `${here.pathname}${here.search}${here.hash}` : location.href;
    location.assign(`/auth/login?rd=${encodeURIComponent(back)}`);
  };
  worlds.signOut = async () => {
    await fetch("/auth/logout", { method: "POST", headers: HEADERS }).catch(() => {});
    if (isOpen() && typeof location.reload === "function")
      location.reload();
  };
  worlds.ready.then((s) => {
    if (!isOpen())
      mountLeave(s);
  });
  function beacon() {
    try {
      const site = currentSite();
      if (navigator.sendBeacon && site && site !== "worlds") {
        navigator.sendBeacon("/api/v1/beacon/visit", new Blob([JSON.stringify({ site })], { type: "application/json" }));
      }
    } catch {}
  }
  openOrigin.then((open2) => {
    if (!open2)
      beacon();
  });
  globalThis.worlds = worlds;
})();
